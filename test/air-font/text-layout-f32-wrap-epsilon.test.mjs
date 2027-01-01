import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText } from '../../src/air-font/text-layout.mjs';

// M444 (WRAPFIX): the Rust layout kernel accumulates glyph advances in f32 and
// reports the tight box width back to JS, which re-measures the same run in f64.
// For CJK text the f32-accumulated width can be a few 1e-6 px *shorter* than the
// f64 advance sum, so a 1e-6 wrap tolerance turns a single-line layout box into
// two painted lines (e.g. 快速开始 -> 快速开 / 始). The wrap epsilon must absorb
// that f32 rounding while still wrapping on genuine (>= 0.01px) overflow.

const CJK_TEXT = '快速开始';
const ADVANCE = 22.982001;

// Rust-style stepwise f32 accumulation of four equal advances.
function f32AccumulatedWidth(advance, count) {
  const step = Math.fround(advance);
  let acc = 0;
  for (let i = 0; i < count; i += 1) acc = Math.fround(acc + step);
  return acc;
}

function makeUniformProvider(advance) {
  return {
    getAdvance() {
      return advance;
    },
    getKern() {
      return 0;
    },
    getMetrics() {
      return { ascent: 12, descent: 4, lineGap: 0 };
    },
  };
}

function layoutCjk(maxWidth, extra = {}) {
  return layoutText({
    text: CJK_TEXT,
    font: { family: 'F', sizePx: 16, weight: 400, style: 'normal' },
    lineHeightPx: 20,
    maxWidth,
    whiteSpace: 'normal',
    metricsProvider: makeUniformProvider(ADVANCE),
    ...extra,
  });
}

test('f32 layout width precondition: f32 accumulation is shorter than f64 sum by 1e-6..1e-4 px', () => {
  const f64Sum = ADVANCE * CJK_TEXT.length;
  const f32Width = f32AccumulatedWidth(ADVANCE, CJK_TEXT.length);
  const shortfall = f64Sum - f32Width;
  assert.ok(f32Width < f64Sum, `f32 width ${f32Width} must be < f64 sum ${f64Sum}`);
  assert.ok(shortfall > 1e-6, `shortfall ${shortfall} must exceed the old 1e-6 tolerance`);
  assert.ok(shortfall < 1e-4, `shortfall ${shortfall} must stay well under the new 1e-4 tolerance`);
  // The exact width the JS paint path computes for the same run.
  const r = layoutCjk(Infinity);
  assert.equal(r.lines.length, 1);
  assert.ok(Math.abs(r.lines[0].width - f64Sum) < 1e-12, `measured line width ${r.lines[0].width} vs f64 sum ${f64Sum}`);
});

test('tight f32 layout box width does not re-wrap a single-line CJK run', () => {
  const f64Sum = ADVANCE * CJK_TEXT.length;
  const f32Width = f32AccumulatedWidth(ADVANCE, CJK_TEXT.length);
  const r = layoutCjk(f32Width);
  assert.equal(r.lines.length, 1, `expected 1 line, got ${JSON.stringify(r.lines.map((l) => l.text))}`);
  assert.equal(r.lines[0].text, CJK_TEXT);
  assert.ok(Math.abs(r.lines[0].width - f64Sum) < 1e-12);
});

test('genuine 0.01px overflow still wraps', () => {
  const f64Sum = ADVANCE * CJK_TEXT.length;
  const r = layoutCjk(f64Sum - 0.01);
  assert.ok(r.lines.length >= 2, `expected >= 2 lines, got ${r.lines.length}: ${JSON.stringify(r.lines.map((l) => l.text))}`);
  assert.ok(r.lines.every((l) => l.text.length > 0));
  assert.equal(r.lines.map((l) => l.text).join(''), CJK_TEXT);
});

test('nowrap keeps the tight f32 layout box on one line', () => {
  const f64Sum = ADVANCE * CJK_TEXT.length;
  const f32Width = f32AccumulatedWidth(ADVANCE, CJK_TEXT.length);
  const r = layoutCjk(f32Width, { whiteSpace: 'nowrap' });
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0].text, CJK_TEXT);
  assert.ok(Math.abs(r.lines[0].width - f64Sum) < 1e-12);
});
