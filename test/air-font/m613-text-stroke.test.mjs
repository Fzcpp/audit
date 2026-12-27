import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createGlyphAtlas,
  emitGlyphQuads,
  normalizeTextStrokeInput,
} from '../../src/air-font/glyph-atlas.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';

// M513/#3 layout options guarantee atlas metrics; reuse the atlas module's
// own test harness shape (simple provider with fixed advances).
function makeAtlas() {
  const atlas = createGlyphAtlas({ maxWidth: 256, maxHeight: 128, padding: 4 });
  atlas.addGlyph({ key: 'A', width: 20, height: 24, bearingX: 1, baselineY: 20, advancePx: 22 });
  atlas.addGlyph({ key: 'B', width: 18, height: 24, bearingX: 1, baselineY: 20, advancePx: 20 });
  return atlas;
}

function linesFor(text = 'AB') {
  const out = layoutText({
    text,
    font: { family: 'test', sizePx: 24 },
    maxWidth: 200,
    metricsProvider: {
      getAdvance(_f, cp) { return cp === 66 ? 20 : 22; },
      getMetrics() { return { ascent: 20, descent: 4 }; },
    },
  });
  return out.lines;
}

test('M613 emitGlyphQuads: no textStroke keeps quads byte-identical to legacy shape', () => {
  const atlas = makeAtlas();
  const lines = linesFor();
  const plain = emitGlyphQuads({ lines, atlas, originX: 10, originY: 20 });
  assert.equal(plain.length, 2);
  assert.deepEqual(Object.keys(plain[0]).sort(), ['clipRect', 'color', 'h', 'u0', 'u1', 'v0', 'v1', 'w', 'x', 'y']);
  assert.equal(plain[0].textStroke, undefined);
  assert.equal(plain[0].strokeVisible, undefined);
  const noStrokeExplicit = emitGlyphQuads({
    lines, atlas, originX: 10, originY: 20,
    textStroke: { width: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
  });
  assert.equal(noStrokeExplicit.length, 2);
  assert.deepEqual(noStrokeExplicit.map((q) => [q.x, q.y, q.w, q.h, q.u0, q.v0, q.u1, q.v1]),
    plain.map((q) => [q.x, q.y, q.w, q.h, q.u0, q.v0, q.u1, q.v1]));
  assert.equal(noStrokeExplicit[0].textStroke, undefined);
});

test('M613 emitGlyphQuads: run-level textStroke expands quad and attaches non-enumerable stroke', () => {
  const atlas = makeAtlas();
  const lines = linesFor();
  const plain = emitGlyphQuads({ lines, atlas, originX: 10, originY: 20 });
  const stroked = emitGlyphQuads({
    lines, atlas, originX: 10, originY: 20,
    textStroke: { width: 2, color: { r: 1, g: 0, b: 0, a: 1 } },
  });
  assert.equal(stroked.length, 2);
  // Enumerable contract keys unchanged (stroke rides on non-enumerable side fields).
  assert.deepEqual(Object.keys(stroked[0]).sort(), Object.keys(plain[0]).sort());
  for (let i = 0; i < 2; i += 1) {
    assert.equal(stroked[i].x, plain[i].x - 2);
    assert.equal(stroked[i].y, plain[i].y - 2);
    assert.equal(stroked[i].w, plain[i].w + 4);
    assert.equal(stroked[i].h, plain[i].h + 4);
    // UV expansion keeps the glyph body sampling identically: body UV fraction
    // of the expanded quad equals the plain quad's UVs.
    const uFrac = (u) => (u - stroked[i].u0) / (stroked[i].u1 - stroked[i].u0);
    assert.ok(Math.abs(uFrac(plain[i].u0) - 2 / stroked[i].w) < 1e-9);
    assert.ok(stroked[i].u0 < plain[i].u0 && stroked[i].u1 > plain[i].u1);
    assert.ok(stroked[i].v0 < plain[i].v0 && stroked[i].v1 > plain[i].v1);
    assert.deepEqual(stroked[i].textStroke, { width: 2, color: [1, 0, 0, 1] });
    assert.equal(stroked[i].strokeVisible, true);
    assert.equal(Object.prototype.propertyIsEnumerable.call(stroked[i], 'textStroke'), false);
  }
  // Stroke color objects are per-quad clones: mutating one cannot affect another.
  stroked[0].textStroke.color[0] = 0.25;
  assert.equal(stroked[1].textStroke.color[0], 1);
});

test('M613 emitGlyphQuads: per-glyph stroke wins, absent color falls back to fill, bad input is ignored', () => {
  const atlas = makeAtlas();
  const lines = linesFor();
  lines[0].glyphs[0].textStroke = { width: 3, color: [0, 1, 0, 0.5] };
  lines[0].glyphs[1].textStroke = { width: 1 }; // color absent -> fill color
  const quads = emitGlyphQuads({
    lines, atlas, originX: 0, originY: 0,
    color: [0.2, 0.4, 0.6, 0.9],
    textStroke: { width: 9, color: { r: 0, g: 0, b: 1, a: 1 } }, // run-level ignored when glyph has its own
  });
  assert.deepEqual(quads[0].textStroke, { width: 3, color: [0, 1, 0, 0.5] });
  assert.deepEqual(quads[1].textStroke, { width: 1, color: [0.2, 0.4, 0.6, 0.9] });

  const badInputs = [
    null, undefined, 42, '2px red', [],
    { width: -1, color: { r: 1, g: 0, b: 0, a: 1 } },
    { width: NaN, color: { r: 1, g: 0, b: 0, a: 1 } },
    { width: Infinity, color: { r: 1, g: 0, b: 0, a: 1 } },
    { width: 2, color: { r: 1, g: 0, b: 0, a: 0 } },
  ];
  // A malformed explicit color falls back to the fill color (resolver parity),
  // it does not disable the stroke.
  const fallbackQuads = emitGlyphQuads({
    lines: linesFor(), atlas,
    textStroke: { width: 2, color: { r: 'x', g: 0, b: 0, a: 1 } },
  });
  assert.deepEqual(fallbackQuads[0].textStroke.color, [1, 1, 1, 1]);
  for (const bad of badInputs) {
    const q = emitGlyphQuads({ lines: linesFor(), atlas, textStroke: bad });
    for (const quad of q) assert.equal(quad.textStroke, undefined, `bad stroke ${JSON.stringify(bad)} must be ignored`);
  }
});

test('M613 normalizeTextStrokeInput: canonical, array, partial and hostile shapes', () => {
  assert.deepEqual(
    normalizeTextStrokeInput({ width: 2.5, color: { r: 1, g: 0.5, b: 0.25, a: 0.75 } }, [1, 1, 1, 1]),
    { width: 2.5, color: [1, 0.5, 0.25, 0.75], visible: true },
  );
  assert.deepEqual(
    normalizeTextStrokeInput({ width: 2, color: [0, 1, 0] }, [1, 1, 1, 1]),
    { width: 2, color: [0, 1, 0, 1], visible: true },
  );
  assert.deepEqual(
    normalizeTextStrokeInput({ width: 2 }, { r: 0.1, g: 0.2, b: 0.3 }),
    { width: 2, color: [0.1, 0.2, 0.3, 1], visible: true },
  );
  assert.equal(normalizeTextStrokeInput({ width: 2 }, undefined), null);
  assert.equal(normalizeTextStrokeInput({ width: 0, color: { r: 1, g: 0, b: 0, a: 1 } }, [1, 1, 1, 1]), null);
  assert.equal(normalizeTextStrokeInput(null, [1, 1, 1, 1]), null);
  const bomb = Object.defineProperty({}, 'width', { get() { throw new Error('hostile'); } });
  assert.equal(normalizeTextStrokeInput(bomb, [1, 1, 1, 1]), null);
  const colorBomb = { width: 1, get color() { throw new Error('hostile'); } };
  assert.equal(normalizeTextStrokeInput(colorBomb, [1, 1, 1, 1]), null);
});

test('M613 normalizeTextStrokeInput: hostile color channel getters degrade to absent (N2)', () => {
  // Throwing r/g/b/a getters inside the stroke color must not propagate:
  // cloneStrokeColor is fully wrapped. A hostile explicit color degrades to
  // the fill-color fallback (same parity as a malformed color already does);
  // a hostile fallback degrades the stroke to absent. Either way: no throw.
  const rBomb = { r: 1, g: 0, b: 0, a: 1 };
  Object.defineProperty(rBomb, 'r', { get() { throw new Error('hostile'); } });
  assert.deepEqual(
    normalizeTextStrokeInput({ width: 2, color: rBomb }, [0.2, 0.4, 0.6, 0.9]),
    { width: 2, color: [0.2, 0.4, 0.6, 0.9], visible: true },
  );
  const aBomb = { r: 1, g: 0, b: 0, a: 1 };
  Object.defineProperty(aBomb, 'a', { get() { throw new Error('hostile'); } });
  assert.deepEqual(
    normalizeTextStrokeInput({ width: 2, color: aBomb }, [0.2, 0.4, 0.6, 0.9]),
    { width: 2, color: [0.2, 0.4, 0.6, 0.9], visible: true },
  );
  // Throwing fallback-fill getters likewise degrade to null, never throw.
  const fillBomb = { r: 1, g: 1, b: 1, a: 1 };
  Object.defineProperty(fillBomb, 'g', { get() { throw new Error('hostile'); } });
  assert.equal(normalizeTextStrokeInput({ width: 2 }, fillBomb), null);
  assert.equal(normalizeTextStrokeInput({ width: 2, color: rBomb }, fillBomb), null);

  // Per-glyph hostile stroke color in emitGlyphQuads must not propagate either:
  // it degrades to the fill fallback, so the quad keeps a stroke in fill color
  // exactly like a malformed explicit color does.
  const atlas = makeAtlas();
  const lines = linesFor();
  lines[0].glyphs[0].textStroke = { width: 2, color: rBomb };
  let quads = null;
  assert.doesNotThrow(() => {
    quads = emitGlyphQuads({ lines, atlas, originX: 0, originY: 0, color: [0.2, 0.4, 0.6, 0.9] });
  });
  assert.deepEqual(quads[0].textStroke, { width: 2, color: [0.2, 0.4, 0.6, 0.9] });
  assert.equal(quads[0].strokeVisible, true);
  // The following glyph (no stroke) is unaffected.
  assert.equal(quads[1].textStroke, undefined);
});

test('M613 emitGlyphQuads: missing glyphs never gain stroke quads; 1000-glyph run stays linear', () => {
  const atlas = makeAtlas();
  const missingLines = [{
    baselineY: 20,
    glyphs: [{ char: 'Z', codePoint: 90, x: 0, advancePx: 10 }],
  }];
  const omitted = emitGlyphQuads({
    lines: missingLines, atlas,
    textStroke: { width: 2, color: { r: 1, g: 0, b: 0, a: 1 } },
  });
  assert.deepEqual(omitted, []);
  const kept = emitGlyphQuads({
    lines: missingLines, atlas, skipMissing: false,
    textStroke: { width: 2, color: { r: 1, g: 0, b: 0, a: 1 } },
  });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].missing, true);
  assert.equal(kept[0].textStroke, undefined);

  // Anti-quadratic guard: one long line of stroke glyphs emits in linear time.
  const many = [];
  for (let i = 0; i < 1000; i += 1) many.push({ char: 'A', codePoint: 65, x: i * 22, advancePx: 22 });
  const t0 = Date.now();
  const quads = emitGlyphQuads({
    lines: [{ baselineY: 20, glyphs: many }],
    atlas,
    textStroke: { width: 1.5, color: { r: 0, g: 0, b: 0, a: 1 } },
  });
  const elapsed = Date.now() - t0;
  assert.equal(quads.length, 1000);
  assert.ok(quads.every((q) => q.textStroke && q.textStroke.width === 1.5));
  assert.ok(elapsed < 2000, `1000-glyph emission took ${elapsed}ms (quadratic suspected)`);
});
