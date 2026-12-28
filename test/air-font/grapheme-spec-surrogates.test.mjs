import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createGraphemeTracker,
  splitGraphemeClusters,
  graphemeClusterBoundaries,
} from '../../src/air-font/grapheme-break.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';

// M1020: UAX #29 扩展字素簇边界对拍（Intl.Segmenter 为测试期 oracle；
// 实现本身纯区间表、wx 安全，见 grapheme-break.mjs）。重点：合法代理对
// （超 BMP 表情/图标）永不拆开、孤立代理码元各自成簇、VS16/ZWJ/RI/
// 组合记号/CRLF 的簇内禁断，并核 text-layout 的 letter-spacing 每簇一步。

const segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

function oracleClusters(text) {
  assert.ok(segmenter, 'Intl.Segmenter required as test oracle (Node 24)');
  return [...segmenter.segment(text)].map((part) => part.segment);
}

function assertMatchesOracle(text, label) {
  const expected = oracleClusters(text);
  assert.deepEqual(splitGraphemeClusters(text), expected, label);
  assert.equal(expected.join(''), text, `${label}: oracle clusters tile the input`);
}

function makeProvider() {
  return {
    getAdvance(_face, cp) {
      if (cp === 0x20) return 4;
      if (cp === 0x0301 || cp === 0x200d || cp === 0xfe0f) return 0;
      if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return 12;
      return 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
}

test('M1020 surrogate pairs (supplementary-plane emoji) stay one cluster', () => {
  const cases = [
    ['paired sparkling heart U+1F496', '\uD83D\uDC96'],
    ['fire U+1F525 between letters', 'x\u{1F525}y'],
    ['grinning face U+1F600', '\u{1F600}'],
    ['max code point U+10FFFF', '\u{10FFFF}'],
    ['supplementary + combining mark', '\u{1F600}\u0301'],
    ['lone high then paired (D83D D83D DC00)', '\uD83D\uD83D\uDC00'],
  ];
  for (const [label, text] of cases) assertMatchesOracle(text, label);
  // Exact expectations (independent of oracle availability):
  assert.deepEqual(splitGraphemeClusters('\uD83D\uDC96'), ['\u{1F496}']);
  assert.deepEqual(splitGraphemeClusters('x\u{1F525}y'), ['x', '\u{1F525}', 'y']);
  assert.deepEqual(splitGraphemeClusters('\uD83D\uD83D\uDC00'), ['\uD83D', '\u{1F400}']);
});

test('M1020 lone surrogates are each their own cluster, never glued to neighbours', () => {
  const cases = [
    ['lone high between letters', 'a\uD83Dx'],
    ['lone low between letters', 'a\uDC00x'],
    ['high high', '\uD83D\uD83Dx'],
    ['low high', '\uDC00\uD83D'],
    ['lone low at start', '\uDC00a'],
    ['lone high at end', 'a\uD83D'],
    ['lone high + ZWJ + fire', '\uD83D\u200D\u{1F525}'],
    ['fire + ZWJ + lone high', '\u{1F525}\u200D\uD83D'],
  ];
  for (const [label, text] of cases) assertMatchesOracle(text, label);
  assert.deepEqual(splitGraphemeClusters('a\uD83Dx'), ['a', '\uD83D', 'x']);
  assert.deepEqual(splitGraphemeClusters('\uDC00\uD83D'), ['\uDC00', '\uD83D']);
  // GB9 still applies after a lone surrogate: a following combining mark joins it.
  assertMatchesOracle('\uD83D\u0301', 'lone high + combining');
  assert.deepEqual(splitGraphemeClusters('\uD83D\u0301'), ['\uD83D\u0301']);
});

test('M1020 game symbols with VS16 (heart/gear/star/arrows) stay one cluster', () => {
  const cases = [
    ['heart + VS16', '\u2764\uFE0F'],
    ['heart + VS15', '\u2764\uFE0E'],
    ['gear + VS16', '\u2699\uFE0F'],
    ['star + VS16', '\u2605\uFE0F'],
    ['arrow NE + VS16', '\u2197\uFE0F'],
    ['double exclamation + VS16', '\u203C\uFE0F'],
    ['copyright + VS16/VS15', '\u00A9\uFE0F\u00A9\uFE0E'],
    ['lone VS16 at string start', '\uFE0F x'],
    ['keycap 1 + VS16 + U+20E3', '1\uFE0F\u20E3'],
    ['supplementary variation selector', '\u{1F600}\u{E0100}'],
  ];
  for (const [label, text] of cases) assertMatchesOracle(text, label);
  assert.deepEqual(splitGraphemeClusters('\u2764\uFE0F'), ['\u2764\uFE0F']);
  assert.deepEqual(splitGraphemeClusters('\u2699\uFE0F'), ['\u2699\uFE0F']);
});

test('M1020 ZWJ emoji sequences never split (GB11), non-pictographic ZWJ still breaks', () => {
  const cases = [
    ['woman + ZWJ + computer', '\u{1F469}\u200D\u{1F4BB}'],
    ['family man+woman+girl', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'],
    ['man skin-tone + ZWJ + computer', '\u{1F468}\u{1F3FF}\u200D\u{1F4BB}'],
    ['heart-on-fire', '\u2764\uFE0F\u200D\u{1F525}'],
    ['rainbow flag', '\u{1F3F3}\uFE0F\u200D\u{1F308}'],
    ['fire ZWJ fire', '\u{1F525}\u200D\u{1F525}'],
    ['emoji + combining + ZWJ + emoji', '\u{1F600}\u0301\u200D\u{1F525}'],
    ['letter + ZWJ + emoji (no GB11)', 'a\u200D\u{1F525}'],
    ['emoji + ZWJ + letter (no GB11)', '\u{1F600}\u200Da'],
    ['ZWJ at string start', '\u200D\u{1F525}'],
    ['double ZWJ breaks GB11 chain', '\u{1F600}\u200D\u200D\u{1F525}'],
    ['tag-sequence subdivision flag', '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'],
  ];
  for (const [label, text] of cases) assertMatchesOracle(text, label);
  assert.equal(splitGraphemeClusters('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}').length, 1);
  assert.deepEqual(splitGraphemeClusters('a\u200D\u{1F525}'), ['a\u200D', '\u{1F525}']);
});

test('M1020 regional indicator pairs (GB12/GB13) and odd runs', () => {
  const cases = [
    ['flag pair', '\u{1F1FA}\u{1F1F8}'],
    ['three RI = pair + single', '\u{1F1FA}\u{1F1F8}\u{1F1E8}'],
    ['four RI = two pairs', '\u{1F1E6}\u{1F1FA}\u{1F1E8}\u{1F1E6}'],
    ['five RI = pair pair single', '\u{1F1E6}\u{1F1FA}\u{1F1E8}\u{1F1E6}\u{1F1FA}'],
    ['flag between letters', 'a\u{1F1E6}\u{1F1FA}b'],
    ['RI + combining + RI breaks pairing', '\u{1F1E6}\u0301\u{1F1FA}'],
    ['skin-tone modifier joins base emoji', '\u{1F44D}\u{1F3FD}'],
    ['lone skin-tone modifier', '\u{1F3FD}'],
  ];
  for (const [label, text] of cases) assertMatchesOracle(text, label);
  assert.deepEqual(splitGraphemeClusters('\u{1F1FA}\u{1F1F8}\u{1F1E8}'), ['\u{1F1FA}\u{1F1F8}', '\u{1F1E8}']);
});

test('M1020 combining marks and CRLF boundaries', () => {
  const cases = [
    ['e + combining acute', 'e\u0301'],
    ['stacked marks', 'a\u0301\u0327'],
    ['leading combining mark is own cluster', '\u0301a'],
    ['CRLF between letters', 'a\r\nb'],
    ['CR alone', '\r\n'.slice(0, 1)],
    ['LF CR is two clusters', '\n\r'],
    ['CRLF + LF', '\r\n\n'],
    ['LF + CRLF', '\n\r\n'],
    ['control breaks around marks', '\u{1F600}\u0000\u0301'],
    ['prepend + CRLF', '\u0600\r\n'],
  ];
  for (const [label, text] of cases) assertMatchesOracle(text, label);
  assert.deepEqual(splitGraphemeClusters('a\r\nb'), ['a', '\r\n', 'b']);
  assert.deepEqual(splitGraphemeClusters('e\u0301'), ['e\u0301']);
});

test('M1020 tracker feed contract: first false, CR then LF joins, no Intl needed', () => {
  const feed = createGraphemeTracker();
  assert.equal(feed(0x2764), false, 'first code point never joins');
  assert.equal(feed(0xfe0f), true, 'VS16 joins its base');
  const crlf = createGraphemeTracker();
  assert.equal(crlf(0x0d), false);
  assert.equal(crlf(0x0a), true, 'GB3: LF joins a preceding CR');
  assert.equal(crlf(0x0a), false, 'a second LF breaks');
  const lone = createGraphemeTracker();
  assert.equal(lone(0x61), false);
  assert.equal(lone(0xd83d), false, 'lone high surrogate code unit breaks');
  assert.equal(lone(0xdc00), false, 'lone low surrogate code unit breaks');
});

test('M1020 graphemeClusterBoundaries never fall inside a cluster', () => {
  assert.deepEqual(graphemeClusterBoundaries(''), []);
  assert.deepEqual(graphemeClusterBoundaries('\u2764\uFE0Fa'), [0, 2, 3]);
  assert.deepEqual(graphemeClusterBoundaries('a\r\nb'), [0, 1, 3, 4]);
  assert.deepEqual(graphemeClusterBoundaries('\u{1F1FA}\u{1F1F8}x'), [0, 4, 5]);
  assert.deepEqual(graphemeClusterBoundaries('e\u0301x'), [0, 2, 3]);
  assert.deepEqual(graphemeClusterBoundaries('\uD83D\uDC96'), [0, 2], 'no boundary inside a surrogate pair');
  // Boundaries slice back to exactly splitGraphemeClusters output.
  const text = '\u2764\uFE0Fa\u{1F525}b\r\ne\u0301';
  const bounds = graphemeClusterBoundaries(text);
  const sliced = [];
  for (let i = 0; i + 1 < bounds.length; i += 1) sliced.push(text.slice(bounds[i], bounds[i + 1]));
  assert.deepEqual(sliced, splitGraphemeClusters(text));
  assert.throws(() => splitGraphemeClusters(42), TypeError);
  assert.throws(() => graphemeClusterBoundaries({}), TypeError);
  assert.deepEqual(splitGraphemeClusters(null), []);
  assert.deepEqual(graphemeClusterBoundaries(undefined), []);
});

test('M1020 layoutText letter-spacing advances once per cluster (emoji/ZWJ/RI/combining)', () => {
  const provider = makeProvider();
  const layout = (text, opts = {}) => layoutText({
    text, font: { sizePx: 16 }, metricsProvider: provider, ...opts,
  });

  // Surrogate-pair emoji + VS16 heart: one letter-spacing step for the cluster,
  // applied at its tail glyph; the surrogate pair is one item, never two halves.
  const heart = layout('\u2764\uFE0F', { letterSpacing: 2 });
  // VS16 is a zero-advance tail glyph: the cluster's single step lands on it (0+2).
  assert.deepEqual(heart.lines[0].glyphs.map((g) => g.advancePx), [10, 2]);
  assert.equal(heart.lines[0].glyphs.map((g) => g.char).join(''), '\u2764\uFE0F');

  const fire = layout('\u{1F525}x', { letterSpacing: 2 });
  assert.deepEqual(fire.lines[0].glyphs.map((g) => g.advancePx), [12, 12]);
  assert.equal(fire.lines[0].glyphs[0].char, '\u{1F525}', 'supplementary emoji is a single glyph item');

  const zwj = layout('\u{1F469}\u200D\u{1F4BB}', { letterSpacing: 2 });
  assert.deepEqual(zwj.lines[0].glyphs.map((g) => g.advancePx), [10, 0, 12],
    'ZWJ sequence gets exactly one letter-spacing step at its tail');

  const flag = layout('\u{1F1FA}\u{1F1F8}', { letterSpacing: 2 });
  assert.deepEqual(flag.lines[0].glyphs.map((g) => g.advancePx), [12, 14]);

  const combining = layout('e\u0301x', { letterSpacing: 2 });
  assert.deepEqual(combining.lines[0].glyphs.map((g) => g.advancePx), [10, 2, 12]);
});
