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

// M1051: the preserve-spaces path (pre-wrap / break-spaces) wraps per
// character; kinsoku must apply there too — no line starts with 。, no line
// ends with an opening bracket.
test('kinsoku preserve: pre-wrap never strands full stop at line start', () => {
  // 'ABCDE。FG' @50 under pre-wrap would hard-split per char; the carry
  // moves 'E。' together -> [ABCD][E。FG].
  assert.deepEqual(lineWidths('ABCDE。FG', 50, { whiteSpace: 'pre-wrap' }), [40, 40]);
});

test('kinsoku preserve: pre-wrap never strands opening bracket at line end', () => {
  assert.deepEqual(lineWidths('ABC（DE', 40, { whiteSpace: 'pre-wrap' }), [30, 30]);
});

test('kinsoku preserve: pre-wrap exact-fit punctuation stays on the line', () => {
  assert.deepEqual(lineWidths('ABCD。EF', 50, { whiteSpace: 'pre-wrap' }), [50, 20]);
  assert.deepEqual(lineWidths('ABCD。（EF', 50, { whiteSpace: 'pre-wrap' }), [50, 30]);
});

test('kinsoku preserve: pre-line collapsed path applies the same rules', () => {
  assert.deepEqual(lineWidths('ABCDE。FG', 50, { whiteSpace: 'pre-line' }), [40, 40]);
});
