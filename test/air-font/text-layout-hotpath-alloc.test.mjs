// M740 TEXTLAYHOT: the structural item plan feeds boundary detection straight
// from its typed columns (kind / cp / hidden) and never materializes a
// per-item object view. These tests pin the boundary semantics on every branch
// that reads those columns (hard breaks, spaces, kept tabs, ZWSP, NBSP/WJ,
// soft hyphen, B2, BB, BA/HY/SY, CJK/emoji, clusters) plus greedy wrapping.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  breakOpportunities,
  clearTextLayoutMemoCaches,
  layoutText,
} from '../../src/air-font/text-layout.mjs';

const WIDTH_16_PROVIDER = {
  getAdvance: () => 16,
  getKern: () => 0,
  getMetrics: () => ({ ascent: 12, descent: 4, lineGap: 1 }),
};

function wrapLines(text, maxWidth, whiteSpace = 'normal', extra = {}) {
  const result = layoutText({
    text,
    font: { family: 'F', sizePx: 16, weight: 400, style: 'normal' },
    lineHeightPx: 17,
    whiteSpace,
    maxWidth,
    metricsProvider: WIDTH_16_PROVIDER,
    ...extra,
  });
  return result.lines.map((line) => ({ text: line.text, width: line.width }));
}

test('M740 breakOpportunities pinned table across every boundary column', () => {
  const cases = [
    // hard breaks / trailing hard break (left/right missing or hard-break)
    ['a\nb', { whiteSpace: 'pre-wrap' }, []],
    ['a\nb', { whiteSpace: 'normal' }, [2]],
    ['a\n', { whiteSpace: 'pre-wrap' }, []],
    ['\na', { whiteSpace: 'pre-wrap' }, []],
    // spaces and kept tabs (kind 1 vs kind 0 cp 0x09)
    ['a\tb', { whiteSpace: 'pre-wrap' }, [2]],
    ['a\tb', { whiteSpace: 'normal' }, [2]],
    ['a  b', { whiteSpace: 'pre-wrap' }, [2, 3]],
    ['a  b', { whiteSpace: 'normal' }, [2]],
    ['中  。', { whiteSpace: 'pre-wrap' }, []],
    ['（ 中', { whiteSpace: 'pre-wrap' }, [2]],
    ['中  。', { whiteSpace: 'normal' }, [2]],
    // ZWSP / NBSP / WJ / GL
    ['a\u200bb', {}, [2]],
    ['a\u200b b', { whiteSpace: 'pre-wrap' }, [3]],
    ['a\u00a0b', {}, []],
    ['中\u2060文', {}, []],
    ['中\ufeff文', {}, []],
    // soft hyphen is the one hidden code point that breaks after
    ['a\u00adb', {}, [2]],
    ['a\u00ad\u0301b', {}, [2]],
    // clusters: combining marks, emoji ZWJ, flags, astral pairs
    ['A\u0301B', {}, []],
    ['👨‍👩‍👧x', {}, [5]],
    ['😀😀', {}, [1]],
    ['\ud800a', {}, []],
    // B2 / BB / BA / HY / SY
    ['中\u2014文', {}, [1, 2]],
    ['word\u2014word', {}, [4, 5]],
    ['a\u2014\u2014b', {}, [1, 3]],
    ['a\u1806b', {}, [1]],
    ['a\u2010b', {}, [2]],
    ['a\u2011b', {}, []],
    ['a-b', {}, [2]],
    ['a-5', {}, []],
    ['2024-01-15', {}, []],
    ['a/b', {}, [2]],
    ['http://x', {}, []],
    ['//x', {}, []],
    // CJK + kinsoku
    ['中。文', {}, [2]],
    ['你好，abc', {}, [1, 3]],
    ['（中文）', {}, [2]],
    ['「中文」', {}, [2]],
    ['中文日本', { whiteSpace: 'nowrap' }, [1, 2, 3]],
    ['中文日本', { whiteSpace: 'pre' }, [1, 2, 3]],
  ];
  for (const [text, options, expected] of cases) {
    assert.deepEqual(
      breakOpportunities(text, options).opportunities,
      expected,
      `opportunities ${JSON.stringify(text)} ${JSON.stringify(options)}`,
    );
  }
});

test('M740 greedy wrapping pinned table (tabs, spaces, soft hyphen, kinsoku, justify)', () => {
  assert.deepEqual(wrapLines('a\tb', undefined, 'pre', { tabSize: '16px' }), [{ text: 'a\tb', width: 48 }]);
  assert.deepEqual(wrapLines('a\tb', 16, 'pre-wrap', { tabSize: '16px' }), [
    { text: 'a\t', width: 32 },
    { text: 'b', width: 16 },
  ]);
  assert.deepEqual(wrapLines('中\t文', undefined, 'pre', { tabSize: '16px' }), [{ text: '中\t文', width: 48 }]);
  assert.deepEqual(wrapLines('a\tb', 16, 'normal', { tabSize: '16px' }), [
    { text: 'a', width: 16 },
    { text: 'b', width: 16 },
  ]);
  assert.deepEqual(wrapLines('hello world', 80), [
    { text: 'hello', width: 80 },
    { text: 'world', width: 80 },
  ]);
  assert.deepEqual(wrapLines('中  。', 16, 'pre-wrap'), [{ text: '中  。', width: 64 }]);
  assert.deepEqual(wrapLines('中  。', 16, 'normal'), [{ text: '中 。', width: 48 }]);
  assert.deepEqual(wrapLines('（ 中', 16, 'pre-wrap'), [
    { text: '（ ', width: 32 },
    { text: '中', width: 16 },
  ]);
  assert.deepEqual(wrapLines('a  b', 16, 'pre-wrap'), [
    { text: 'a ', width: 32 },
    { text: ' ', width: 16 },
    { text: 'b', width: 16 },
  ]);
  assert.deepEqual(wrapLines('a\u200bb', 16), [
    { text: 'a\u200b', width: 16 },
    { text: 'b', width: 16 },
  ]);
  assert.deepEqual(wrapLines('a\u00a0b', 16), [{ text: 'a\u00a0b', width: 48 }]);
  assert.deepEqual(wrapLines('a\u2060b', 16), [{ text: 'a\u2060b', width: 32 }]);
  assert.deepEqual(wrapLines('word\u2014word', 48), [
    { text: 'word', width: 64 },
    { text: '\u2014', width: 16 },
    { text: 'word', width: 64 },
  ]);
  assert.deepEqual(wrapLines('a\u2014\u2014b', 16), [
    { text: 'a', width: 16 },
    { text: '\u2014\u2014', width: 32 },
    { text: 'b', width: 16 },
  ]);
  assert.deepEqual(wrapLines('a-b', 16), [
    { text: 'a-', width: 32 },
    { text: 'b', width: 16 },
  ]);
  assert.deepEqual(wrapLines('http://x', 48), [{ text: 'http://x', width: 128 }]);
  assert.deepEqual(wrapLines('a\u1806b', 16), [
    { text: 'a', width: 16 },
    { text: '\u1806b', width: 32 },
  ]);
  assert.deepEqual(wrapLines('中。文', 16), [
    { text: '中。', width: 32 },
    { text: '文', width: 16 },
  ]);
  assert.deepEqual(wrapLines('你好，abc', 32), [
    { text: '你', width: 16 },
    { text: '好，', width: 32 },
    { text: 'abc', width: 48 },
  ]);
  assert.deepEqual(wrapLines('（中）', 16), [{ text: '（中）', width: 48 }]);
  assert.deepEqual(wrapLines('A\u0301B', 16), [{ text: 'A\u0301B', width: 48 }]);
  assert.deepEqual(wrapLines('a\u00adb', 20), [{ text: 'a\u00adb', width: 32 }]);
  assert.deepEqual(wrapLines('a\u00adb', 40), [
    { text: 'a-', width: 32 },
    { text: 'b', width: 16 },
  ]);
  assert.deepEqual(wrapLines('a\u00adb c', 48), [
    { text: 'a\u00adb', width: 32 },
    { text: 'c', width: 16 },
  ]);
  // justify: soft-wrapped lines stretch to the limit, the last line does not.
  const justified = layoutText({
    text: 'hello world',
    font: { family: 'F', sizePx: 16, weight: 400, style: 'normal' },
    lineHeightPx: 17,
    whiteSpace: 'normal',
    maxWidth: 80,
    textAlign: 'justify',
    metricsProvider: WIDTH_16_PROVIDER,
  });
  assert.deepEqual(justified.lines.map((line) => line.width), [80, 80]);
  assert.equal('justifyExtra' in justified.lines[0], false, 'zero justify extra is not attached');
});

test('M740 typed-column boundaries are stable across memo hits/misses and long inputs', () => {
  const text = '你好，abc \u2014\u2014 http://x 中  。 \t a-5 a-b a\u200bb a\u00a0b a\u00adb 😀😀 👨‍👩‍👧x A\u0301B';
  const expected = breakOpportunities(text, { whiteSpace: 'pre-wrap' }).opportunities.slice();
  const expectedWrapped = wrapLines(text, 64, 'pre-wrap', { tabSize: '16px' });
  clearTextLayoutMemoCaches();
  for (let round = 0; round < 4; round += 1) {
    assert.deepEqual(breakOpportunities(text, { whiteSpace: 'pre-wrap' }).opportunities, expected, `round ${round}`);
    assert.deepEqual(wrapLines(text, 64, 'pre-wrap', { tabSize: '16px' }), expectedWrapped, `round ${round}`);
  }
  // Unique long strings force fresh structural plans (cache misses) every call;
  // the boundary scan must stay O(n) and produce widths within the limit.
  for (let k = 0; k < 24; k += 1) {
    const unique = `${k}:` + '中a，b（c）\u2014\u00ad \t'.repeat(120);
    const lines = wrapLines(unique, 80, 'pre-wrap', { tabSize: '16px' });
    assert.ok(lines.length > 1, `unique ${k} wraps into several lines`);
    for (const line of lines) assert.ok(line.width <= 80 + 1e-6, `unique ${k} line width ${line.width}`);
    assert.equal(lines.map((line) => line.text).join(''), unique.replace(/\n/g, ''));
  }
});
