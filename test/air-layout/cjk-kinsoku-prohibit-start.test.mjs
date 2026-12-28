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
test('kinsoku: fits exactly — no carry when the punctuation fits on the line', () => {
  // 'ABCDE。FG' @60: 。 fits on line 1 ([60][20]); carry must not fire.
  assert.deepEqual(lineWidths('ABCDE。FG', 60), [60, 20]);
  // 'ABCD。EF' @50: 。 is the 5th glyph and fits exactly.
  assert.deepEqual(lineWidths('ABCD。EF', 50), [50, 20]);
});
