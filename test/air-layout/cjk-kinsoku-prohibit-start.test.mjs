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

// M1051: a prohibit-line-start glyph (。 ， 、 ： 。 etc.) must not begin a
// line. When greedy packing would strand it at a line start, the preceding
// glyph travels with it to the next line (no hanging, no orphan).
test('kinsoku: trailing full stop travels with its preceding glyph', () => {
  // 'ABCDE。FG' @50: greedy [ABCDE][。FG] strands '。' at line 2 start.
  // Kinsoku carry -> [ABCD][E。FG].
  assert.deepEqual(lineWidths('ABCDE。FG', 50), [40, 40]);
});

test('kinsoku: comma and ideographic comma travel with preceding glyph', () => {
  assert.deepEqual(lineWidths('ABCDE，FG', 50), [40, 40]);
  assert.deepEqual(lineWidths('AB、CD', 20), [10, 20, 20]);
});

test('kinsoku: closing brackets and quotes never start a line', () => {
  assert.deepEqual(lineWidths('ABCDE）FG', 50), [40, 40]);
  assert.deepEqual(lineWidths('AB】CD', 20), [10, 20, 20]);
  assert.deepEqual(lineWidths('AB》CD', 20), [10, 20, 20]);
  assert.deepEqual(lineWidths('AB』CD', 20), [10, 20, 20]);
  assert.deepEqual(lineWidths('AB」CD', 20), [10, 20, 20]);
});

test('kinsoku: ellipsis and middle dot never start a line', () => {
  assert.deepEqual(lineWidths('AB…CD', 20), [10, 20, 20]);
  assert.deepEqual(lineWidths('AB·CD', 20), [10, 20, 20]);
  assert.deepEqual(lineWidths('AB・CD', 20), [10, 20, 20]);
});

test('kinsoku: small kana, prolonged sound mark and iteration marks never start a line', () => {
  // 々 is prohibit-start: [々][々々] keeps the second with the first pair.
  assert.deepEqual(lineWidths('々々々', 20), [10, 20]);
  // ぁ is prohibit-start too; 'あぁあ' packs [あぁ][あ] legally (no strand).
  assert.deepEqual(lineWidths('あぁあ', 20), [20, 10]);
  // 'ー' as a hard-split boundary: 'AーB' at 20 packs [Aー][B] legally.
  assert.deepEqual(lineWidths('AーB', 20), [20, 10]);
});

test('kinsoku: fits exactly — no carry when the punctuation fits on the line', () => {
  // 'ABCDE。FG' @60: 。 fits on line 1 ([60][20]); carry must not fire.
  assert.deepEqual(lineWidths('ABCDE。FG', 60), [60, 20]);
  // 'ABCD。EF' @50: 。 is the 5th glyph and fits exactly.
  assert.deepEqual(lineWidths('ABCD。EF', 50), [50, 20]);
});

test('kinsoku: degenerate narrow width keeps the punctuation attached without looping', () => {
  // 'AB。' @20: 'B。' is an unbreakable pair (min-content 20) -> [A][B。]; the
  // pair itself exceeds the line but must not strand '。' alone.
  assert.deepEqual(lineWidths('AB。', 20), [10, 20]);
});
