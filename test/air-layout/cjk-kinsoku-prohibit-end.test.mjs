import assert from 'node:assert/strict';
import { test } from 'node:test';
import { charMeasurer, el, layout, text } from './helpers.mjs';

function lineWidths(value, width, styleSpec) {
  const t = text(value, styleSpec || {});
  const root = el({ width }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb, `layout box for ${JSON.stringify(value)}`);
  return tb.lines.map((l) => l.w);
}

// M1051: a prohibit-line-end glyph (opening bracket/quote) must not end a
// line alone; it travels with the following glyph to the next line.
test('kinsoku: opening bracket travels with the following glyph', () => {
  // 'ABC（DE' @40: greedy [ABC（][DE] strands '（' at line end. Kinsoku ->
  // [ABC][（DE]; the following glyph 'D' stays attached to the bracket.
  assert.deepEqual(lineWidths('ABC（DE', 40), [30, 30]);
  // 'ABCD「EF' @40: '「' sits mid-line-1 ([ABCD][「EF]) — the bracket is
  // never the last glyph of its line.
  assert.deepEqual(lineWidths('ABCD「EF', 40), [40, 30]);
});

test('kinsoku: opening bracket at exact fit stays attached on the line', () => {
  // 'ABCD。（EF' @50: '。' closes line 1, '（' opens line 2 with 'EF' — the
  // bracket is never the last glyph of line 1 and never alone on line 2.
  assert.deepEqual(lineWidths('ABCD。（EF', 50), [50, 30]);
  assert.deepEqual(lineWidths('ABCD。（EF', 60), [50, 30]);
});

test('kinsoku: ASCII opening bracket keeps following word together (M817 contract)', () => {
  // 'bar (foo baz' @80: piece 'bar (foo' (80px) is unbreakable; lines [80,30]
  // and min-content 80 — deleting the prohibit-end merge drops it to 40.
  assert.deepEqual(lineWidths('bar (foo baz', 80), [80, 30]);
});

test('kinsoku: opening bracket followed by space still attaches to previous word', () => {
  // 'AB（ CD' — the bracket+space boundary must not strand '（' at line end.
  const widths = lineWidths('AB（ CD', 30);
  assert.deepEqual(widths, [30, 20]);
});

test('kinsoku: plain ASCII words still break legally at spaces and hard-split', () => {
  // No prohibit glyphs involved: existing behavior is untouched.
  assert.deepEqual(lineWidths('hello. world', 60), [60, 50]);
  assert.deepEqual(lineWidths('abcdef', 50), [50, 10]);
  assert.deepEqual(lineWidths('hello world', 100), [50, 50]);
});
