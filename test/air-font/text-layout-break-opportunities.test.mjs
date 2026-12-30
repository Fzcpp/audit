// M389 TEXT-1: JS oracle `breakOpportunities` (additive export in
// src/air-font/text-layout.mjs) — structural soft-wrap opportunities mirror the
// exact boundaries `layoutText` treats as breakable (canBreakAtBoundary over the
// same item plan). These tests pin the oracle semantics that the Rust kernel
// `text-layout-v1` slice is parity-checked against.
import test from 'node:test';
import assert from 'node:assert/strict';
import { breakOpportunities, layoutText } from '../../src/air-font/text-layout.mjs';

const WIDTH_16_PROVIDER = {
  getAdvance: () => 16,
  getKern: () => 0,
  getMetrics: () => ({ ascent: 12, descent: 4, lineGap: 1 }),
};

function wrapLines(text, maxWidth, whiteSpace = 'normal') {
  const result = layoutText({
    text,
    font: { family: 'F', sizePx: 16, weight: 400, style: 'normal' },
    lineHeightPx: 17,
    whiteSpace,
    maxWidth,
    metricsProvider: WIDTH_16_PROVIDER,
  });
  return result.lines.map((line) => line.text);
}

test('breakOpportunities is purely structural and returns normalized text + scalar indices', () => {
  const collapsed = breakOpportunities('a  b', { whiteSpace: 'normal' });
  assert.equal(collapsed.text, 'a b');
  assert.equal(collapsed.preserveSpaces, false);
  assert.deepEqual(collapsed.opportunities, [2]);

  const pre = breakOpportunities('a  b', { whiteSpace: 'pre-wrap' });
  assert.equal(pre.text, 'a  b');
  assert.equal(pre.preserveSpaces, true);
  assert.deepEqual(pre.opportunities, [2, 3]);

  // Wrapping modes still report structural opportunities.
  assert.deepEqual(breakOpportunities('中文日本', { whiteSpace: 'nowrap' }).opportunities, [1, 2, 3]);
  assert.deepEqual(breakOpportunities('中文日本', { whiteSpace: 'pre' }).opportunities, [1, 2, 3]);

  // Empty / single scalar: no opportunities.
  assert.deepEqual(breakOpportunities('', {}).opportunities, []);
  assert.deepEqual(breakOpportunities('a', {}).opportunities, []);

  // textTransform is applied before the structural plan (uppercase keeps CJK/Latin shape).
  const transformed = breakOpportunities('ab cd', { textTransform: 'uppercase' });
  assert.equal(transformed.text, 'AB CD');
  assert.deepEqual(transformed.opportunities, [3]);
});

test('breakOpportunities mirrors UAX #14 kinsoku / GL / WJ / ZWSP / B2 / BB / BA-HY-SY rules', () => {
  // CJK per-scalar breaks; prohibit-start punctuation attaches to the previous scalar.
  assert.deepEqual(breakOpportunities('中文日本').opportunities, [1, 2, 3]);
  assert.deepEqual(breakOpportunities('中。文').opportunities, [2]);
  assert.deepEqual(breakOpportunities('你好，abc').opportunities, [1, 3]);
  // Prohibit-end opening brackets never end a line.
  assert.deepEqual(breakOpportunities('（中文）').opportunities, [2]);
  assert.deepEqual(breakOpportunities('「中文」').opportunities, [2]);
  // GL (NBSP) and WJ (U+2060 / U+FEFF) forbid breaks on both sides.
  assert.deepEqual(breakOpportunities('a\u00a0b').opportunities, []);
  assert.deepEqual(breakOpportunities('中\u2060文').opportunities, []);
  assert.deepEqual(breakOpportunities('中\ufeff文').opportunities, []);
  // LB7/LB8: no break before ZWSP, break allowed after it.
  assert.deepEqual(breakOpportunities('a\u200bb').opportunities, [2]);
  // B2 em dash breaks on both sides, but not between two B2 dashes.
  assert.deepEqual(breakOpportunities('中\u2014文').opportunities, [1, 2]);
  assert.deepEqual(breakOpportunities('word\u2014word').opportunities, [4, 5]);
  assert.deepEqual(breakOpportunities('a\u2014\u2014b').opportunities, [1, 3]);
  // BB (U+1806) breaks before only.
  assert.deepEqual(breakOpportunities('a\u1806b').opportunities, [1]);
  // HY: break after hyphen except before a digit; SY: slash breaks except `//`.
  assert.deepEqual(breakOpportunities('a-b').opportunities, [2]);
  assert.deepEqual(breakOpportunities('a-5').opportunities, []);
  assert.deepEqual(breakOpportunities('2024-01-15').opportunities, []);
  assert.deepEqual(breakOpportunities('a/b').opportunities, [2]);
  assert.deepEqual(breakOpportunities('http://x').opportunities, []);
  assert.deepEqual(breakOpportunities('//x').opportunities, []);
  // BA U+2010 breaks after; GL U+2011 never breaks.
  assert.deepEqual(breakOpportunities('a\u2010b').opportunities, [2]);
  assert.deepEqual(breakOpportunities('a\u2011b').opportunities, []);
  // Soft hyphen U+00AD is a break-after opportunity.
  assert.deepEqual(breakOpportunities('a\u00adb').opportunities, [2]);
  // ASCII punctuation does not invent breaks inside a word.
  assert.deepEqual(breakOpportunities('12:30').opportunities, []);
  assert.deepEqual(breakOpportunities('100%done').opportunities, []);
  assert.deepEqual(breakOpportunities('don\u2019t').opportunities, []);
});

test('breakOpportunities never breaks inside a grapheme cluster (ZWJ / combining / emoji)', () => {
  assert.deepEqual(breakOpportunities('A\u0301B').opportunities, []);
  assert.deepEqual(breakOpportunities('👨‍👩‍👧x').opportunities, [5]);
  assert.deepEqual(breakOpportunities('😀😀').opportunities, [1]);
  // Pre-wrap lookahead: a space run before a prohibit-start scalar cannot break;
  // a space run before an ordinary scalar breaks after the run (boundary 2).
  assert.deepEqual(breakOpportunities('中  。', { whiteSpace: 'pre-wrap' }).opportunities, []);
  assert.deepEqual(breakOpportunities('（ 中', { whiteSpace: 'pre-wrap' }).opportunities, [2]);
  // Hard breaks never carry opportunities across the break scalar.
  assert.deepEqual(breakOpportunities('a\nb', { whiteSpace: 'pre-wrap' }).opportunities, []);
});

test('breakOpportunities agrees with layoutText greedy wrapping at narrow widths', () => {
  // Narrow width forces a break at the first legal opportunity: the first line
  // must end exactly at the first opportunity (or kinsoku-carry past it).
  const cases = [
    ['中文日本', [1, 2, 3], ['中', '文', '日', '本']],
    ['中。文', [2], ['中。', '文']],
    ['（中文）', [2], ['（中', '文）']],
    ['a-b', [2], ['a-', 'b']],
    ['a\u200bb', [2], ['a\u200b', 'b']],
    ['word\u2014word', [4, 5], ['word', '—', 'word']],
  ];
  for (const [text, expectedOpportunities, expectedLines] of cases) {
    const info = breakOpportunities(text);
    assert.deepEqual(info.opportunities, expectedOpportunities, `opportunities ${JSON.stringify(text)}`);
    assert.deepEqual(wrapLines(text, 0.001), expectedLines, `layoutText narrow wrap ${JSON.stringify(text)}`);
  }
  // NBSP keeps the phrase on one line at any width.
  assert.deepEqual(wrapLines('a\u00a0b', 0.001), ['a\u00a0b']);
  assert.deepEqual(breakOpportunities('a\u00a0b').opportunities, []);
});
