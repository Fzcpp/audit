import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createGraphemeTracker,
  splitGraphemeClusters,
  graphemeClusterBoundaries,
} from '../../src/air-font/grapheme-break.mjs';

// M1307 wave-26: emoji / CJK cluster boundaries for air-font grapheme-break.
//
// Return-shape contract under test (from grapheme-break.mjs docs):
// - splitGraphemeClusters(text) -> string[] of extended grapheme clusters
//   (UAX #29); join('') tiles the input exactly.
// - graphemeClusterBoundaries(text) -> UTF-16 code-unit offsets including
//   0 and text.length ([] for empty/null/undefined). Offsets are JS string
//   indices, so a supplementary code point spans 2 units and a boundary
//   must never land between a high and a low surrogate.
// - createGraphemeTracker() -> feed(cp): cp is a code point
//   (String.prototype.codePointAt口径, >0xFFFF for astral), true = joins
//   previous cluster. Feeding raw UTF-16 units from charCodeAt is caller
//   misuse and is NOT the supported contract (valid pairs are merged by
//   for..of iteration in split/boundaries and by text-layout consumers).
//
// Documented scope: module implements full extended grapheme clusters
// (GB3/GB4/GB5, GB6-GB8 Hangul, GB9/GB9a Extend/SpacingMark/ZWJ,
// GB9b Prepend, GB9c Indic conjunct, GB11 pictographic ZWJ sequences,
// GB12/GB13 regional-indicator pairs) via range tables + binary search --
// no Intl.Segmenter dependency at runtime. Intl.Segmenter is used here
// only as a test oracle where available; every case also pins exact
// literal expectations so a missing oracle cannot mask a regression.

const segmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null;

function oracleClusters(text) {
  if (!segmenter) return null;
  return [...segmenter.segment(text)].map((part) => part.segment);
}

// Exact-literal expectations first (oracle-independent), then oracle cross-check.
function assertClusters(text, expected, label) {
  assert.deepEqual(splitGraphemeClusters(text), expected, label);
  assert.equal(expected.join(''), text, `${label}: expected clusters tile input`);
  const oracle = oracleClusters(text);
  if (oracle) assert.deepEqual(expected, oracle, `${label}: matches Intl.Segmenter`);
}

function assertBoundaries(text, expected, label) {
  const actual = graphemeClusterBoundaries(text);
  assert.deepEqual(actual, expected, label);
  if (text.length === 0) {
    assert.deepEqual(actual, [], `${label}: empty text has no boundaries`);
    return;
  }
  assert.equal(actual[0], 0, `${label}: starts at 0`);
  assert.equal(actual[actual.length - 1], text.length, `${label}: ends at text.length`);
  for (let i = 1; i < actual.length; i += 1) {
    assert.ok(actual[i] > actual[i - 1], `${label}: strictly increasing at ${i}`);
  }
  // Never split a valid surrogate pair.
  for (const b of actual) {
    if (b > 0 && b < text.length) {
      const hi = text.charCodeAt(b - 1);
      const lo = text.charCodeAt(b);
      assert.ok(
        !(hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff),
        `${label}: boundary ${b} splits a surrogate pair`,
      );
    }
  }
  // Boundaries slice back to exactly splitGraphemeClusters output.
  const sliced = [];
  for (let i = 0; i + 1 < actual.length; i += 1) sliced.push(text.slice(actual[i], actual[i + 1]));
  assert.deepEqual(sliced, splitGraphemeClusters(text), `${label}: slices equal clusters`);
}

test('M1307 ASCII and CJK: one cluster per BMP code point, unit offsets', () => {
  assertClusters('abc', ['a', 'b', 'c'], 'ASCII abc');
  assertBoundaries('abc', [0, 1, 2, 3], 'ASCII abc boundaries');

  const yang = '\u7F8A\u4E86\u4E2A\u7F8A'; // 羊了个羊
  assertClusters(yang, ['\u7F8A', '\u4E86', '\u4E2A', '\u7F8A'], 'CJK 羊了个羊');
  assert.equal(splitGraphemeClusters(yang).length, 4);
  assertBoundaries(yang, [0, 1, 2, 3, 4], 'CJK boundaries are 1 unit each');

  // CJK base + combining mark: the mark joins the ideograph (GB9), next letter breaks.
  assertClusters('\u6700\u0301a', ['\u6700\u0301', 'a'], 'CJK + combining acute');
  assertBoundaries('\u6700\u0301a', [0, 2, 3], 'CJK + combining boundaries');

  // Supplementary-plane CJK (U+20000/U+20001): each ideograph is one
  // cluster spanning 2 UTF-16 units -- neither half is a boundary.
  assertClusters('\u{20000}\u{20001}', ['\u{20000}', '\u{20001}'], 'CJK Ext-B astral pair');
  assertBoundaries('\u{20000}\u{20001}', [0, 2, 4], 'CJK Ext-B boundaries');
});

test('M1307 surrogate-pair emoji never split (🐑🔥 -> [0,2,4])', () => {
  assertClusters('\u{1F411}', ['\u{1F411}'], 'single sheep U+1F411');
  assertBoundaries('\u{1F411}', [0, 2], 'single sheep boundaries');

  const pair = '\u{1F411}\u{1F525}'; // 🐑🔥
  assert.equal(pair.length, 4, 'two astral emoji = 4 UTF-16 units');
  assertClusters(pair, ['\u{1F411}', '\u{1F525}'], 'sheep+fire are two clusters');
  assertBoundaries(pair, [0, 2, 4], 'boundaries [0,2,4] -- never 1 or 3 inside a pair');
  assert.ok(!graphemeClusterBoundaries(pair).includes(1));
  assert.ok(!graphemeClusterBoundaries(pair).includes(3));

  // Same characters written as explicit surrogate halves must cluster identically.
  assertClusters('\uD83D\uDC11\uD83D\uDD25', ['\u{1F411}', '\u{1F525}'], 'explicit surrogate halves');
  assertBoundaries('x\u{1F525}y', [0, 1, 3, 4], 'fire between letters, pair interior skipped');

  // Lone surrogates: each is its own cluster (Intl.Segmenter口径), never glued.
  assertClusters('a\uD83Dx', ['a', '\uD83D', 'x'], 'lone high between letters');
  assertClusters('a\uDC00x', ['a', '\uDC00', 'x'], 'lone low between letters');
  assertBoundaries('a\uD83Dx', [0, 1, 2, 3], 'lone high boundaries');
  // GB9 still applies after a lone surrogate: following combining mark joins it.
  assertClusters('\uD83D\u0301', ['\uD83D\u0301'], 'lone high + combining joins (GB9)');
});

test('M1307 ZWJ emoji sequences are single clusters (GB11), non-pictographic ZWJ breaks', () => {
  assertClusters('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}',
    ['\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'], 'family man+woman+girl single cluster');
  assertBoundaries('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', [0, 8], 'family boundaries');
  assertClusters('\u{1F469}\u200D\u{1F4BB}', ['\u{1F469}\u200D\u{1F4BB}'], 'woman technologist');
  assertClusters('\u{1F469}\u{1F3FD}\u200D\u{1F4BB}',
    ['\u{1F469}\u{1F3FD}\u200D\u{1F4BB}'], 'skin tone inside GB11 chain');
  assertClusters('\u2764\uFE0F\u200D\u{1F525}', ['\u2764\uFE0F\u200D\u{1F525}'], 'heart-on-fire');
  assertClusters('\u{1F3F3}\uFE0F\u200D\u{1F308}', ['\u{1F3F3}\uFE0F\u200D\u{1F308}'], 'rainbow flag');
  assertClusters('\u{1F600}\u0301\u200D\u{1F525}', ['\u{1F600}\u0301\u200D\u{1F525}'],
    'combining mark inside GB11 Extend* chain');

  // GB11 requires Extended_Pictographic on both sides: ZWJ itself joins the
  // left cluster (GB9), but the break falls before the right code point.
  assertClusters('a\u200D\u{1F525}', ['a\u200D', '\u{1F525}'], 'letter+ZWJ+emoji breaks after ZWJ');
  assertClusters('\u{1F600}\u200Da', ['\u{1F600}\u200D', 'a'], 'emoji+ZWJ+letter breaks after ZWJ');
  assertClusters('\u{1F600}\u200D\u200D\u{1F525}', ['\u{1F600}\u200D\u200D', '\u{1F525}'],
    'double ZWJ breaks the GB11 chain');
  assertClusters('\u200D\u{1F600}', ['\u200D', '\u{1F600}'], 'leading ZWJ is its own cluster');
});

test('M1307 flags (regional-indicator pairs), skin tones, keycaps and tag flags', () => {
  assertClusters('\u{1F1FA}\u{1F1F8}', ['\u{1F1FA}\u{1F1F8}'], 'US flag single cluster');
  assertBoundaries('\u{1F1FA}\u{1F1F8}', [0, 4], 'US flag boundaries');
  assertClusters('\u{1F1E6}\u{1F1FA}\u{1F1E8}', ['\u{1F1E6}\u{1F1FA}', '\u{1F1E8}'],
    'three RI = pair + single');
  assertClusters('\u{1F1E6}\u{1F1FA}\u{1F1E8}\u{1F1E6}',
    ['\u{1F1E6}\u{1F1FA}', '\u{1F1E8}\u{1F1E6}'], 'four RI = two pairs');
  assertClusters('a\u{1F1E6}\u{1F1FA}b', ['a', '\u{1F1E6}\u{1F1FA}', 'b'], 'flag between letters');

  assertClusters('\u{1F44D}\u{1F3FD}', ['\u{1F44D}\u{1F3FD}'], 'thumbs-up + skin tone');
  assertClusters('\u{1F600}\u{1F3FD}\u{1F3FE}', ['\u{1F600}\u{1F3FD}\u{1F3FE}'],
    'two stacked skin-tone modifiers join the base');
  assertClusters('\u{1F3FD}', ['\u{1F3FD}'], 'lone skin-tone modifier is its own cluster');

  assertClusters('1\uFE0F\u20E3', ['1\uFE0F\u20E3'], 'keycap sequence');
  assertClusters('\u2764\uFE0F', ['\u2764\uFE0F'], 'heart + VS16');
  assertClusters('\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
    ['\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}'],
    'tag-sequence subdivision flag (England)');
});

test('M1307 combining marks never split before the mark (GB9)', () => {
  assertClusters('e\u0301', ['e\u0301'], 'e + combining acute is one cluster');
  assertBoundaries('e\u0301', [0, 2], 'e+acute boundaries');
  assertClusters('e\u0301x', ['e\u0301', 'x'], 'break after the cluster, not before the mark');
  assertClusters('a\u0301\u0327', ['a\u0301\u0327'], 'stacked combining marks');
  assertClusters('\u0301a', ['\u0301', 'a'], 'leading combining mark is its own cluster');
  assertClusters('\u0301', ['\u0301'], 'single leading mark');
  assertClusters('\u304B\u3099', ['\u304B\u3099'], 'kana + combining voiced mark U+3099');
});

test('M1307 mixed HUD string tiles exactly and boundaries slice back to clusters', () => {
  // 羊了个羊 a 🐑🔥 e+acute 🇺🇸 : BMP CJK, astral pair, combining, RI pair in one string.
  const text = '\u7F8A\u4E86\u4E2A\u7F8Aa\u{1F411}\u{1F525}e\u0301\u{1F1FA}\u{1F1F8}';
  assertClusters(text,
    ['\u7F8A', '\u4E86', '\u4E2A', '\u7F8A', 'a', '\u{1F411}', '\u{1F525}', 'e\u0301', '\u{1F1FA}\u{1F1F8}'],
    'mixed HUD clusters');
  assertBoundaries(text, [0, 1, 2, 3, 4, 5, 7, 9, 11, 15], 'mixed HUD boundaries');
  assert.equal(splitGraphemeClusters(text).join(''), text, 'clusters reassemble to the input');
});

test('M1307 tracker contract: code-point feed, first never joins, pair is one cp', () => {
  const feed = createGraphemeTracker();
  assert.equal(feed(0x61), false, 'first code point never joins');
  assert.equal(feed(0x62), false, 'next ASCII breaks');
  assert.equal(feed(0x301), true, 'combining acute joins previous (GB9)');

  // Astral code points arrive as single >0xFFFF values (codePointAt口径):
  // two emoji code points break between clusters but neither is split.
  const emoji = createGraphemeTracker();
  assert.equal(emoji(0x1f411), false, 'sheep first (single astral cp, not two units)');
  assert.equal(emoji(0x1f525), false, 'fire breaks after sheep -- pair interior never fed');

  const zwj = createGraphemeTracker();
  assert.equal(zwj(0x1f469), false);
  assert.equal(zwj(0x200d), true, 'ZWJ joins left (GB9)');
  assert.equal(zwj(0x1f4bb), true, 'GB11 joins pictographic after ZWJ chain');

  const flag = createGraphemeTracker();
  assert.equal(flag(0x1f1fa), false);
  assert.equal(flag(0x1f1f8), true, 'second RI joins the pair (GB12/13)');
  assert.equal(flag(0x1f1e8), false, 'third RI breaks');

  // Lone surrogate code units fed individually each break (documented口径:
  // isolated surrogates are their own clusters), unlike a valid pair fed
  // as one astral code point above.
  const lone = createGraphemeTracker();
  assert.equal(lone(0x61), false);
  assert.equal(lone(0xd83d), false, 'lone high surrogate unit breaks');
  assert.equal(lone(0xdc00), false, 'lone low surrogate unit breaks');
});

test('M1307 empty/null/undefined and non-string inputs', () => {
  assert.deepEqual(splitGraphemeClusters(''), []);
  assert.deepEqual(splitGraphemeClusters(null), []);
  assert.deepEqual(splitGraphemeClusters(undefined), []);
  assert.deepEqual(graphemeClusterBoundaries(''), []);
  assert.deepEqual(graphemeClusterBoundaries(null), []);
  assert.deepEqual(graphemeClusterBoundaries(undefined), []);
  assertBoundaries('', [], 'empty boundaries');
  assert.throws(() => splitGraphemeClusters(42), TypeError);
  assert.throws(() => graphemeClusterBoundaries({}), TypeError);
});

test('M1307 oracle sweep: emoji/CJK-relevant strings match Intl.Segmenter when present', () => {
  if (!segmenter) return; // exact-literal tests above still pin the behavior
  const cases = [
    'abc', '\u7F8A\u4E86\u4E2A\u7F8A', '\u{1F411}\u{1F525}', '\u{1F411}', '\u{1F525}',
    '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', '\u{1F469}\u200D\u{1F4BB}',
    '\u{1F1FA}\u{1F1F8}', '\u{1F1E6}\u{1F1FA}\u{1F1E8}', 'e\u0301', 'e\u0301x',
    '\u6700\u0301a', '\u{20000}\u{20001}', '\u{1F600}\u{1F3FF}',
    '\u2764\uFE0F\u200D\u{1F525}', '\u{1F3F3}\uFE0F\u200D\u{1F308}',
    '1\uFE0F\u20E3', '#\uFE0F\u20E3', 'a\u200D\u{1F525}', '\u{1F600}\u200Da',
    '\u200D\u{1F600}', '\u{1F600}\u200D\u200D\u{1F525}',
    '\uD83D\u0301', '\u{1F600}\uDC00',
    '\uAC00\u11A8', '\u1100\u1160\u11A8', '\u0915\u094D\u0937', '\u0600\u0627',
    'a\r\nb', '\r\n', '\n\r', 'a\u200Bb', 'a\u00ADb',
    '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
    '\u0301a', '\u{1F600}\u0301\u200D\u{1F525}', '\u{1F1E6}\u0301\u{1F1FA}',
  ];
  for (const text of cases) {
    assert.deepEqual(splitGraphemeClusters(text), oracleClusters(text),
      `oracle match for ${JSON.stringify(text)}`);
    assertBoundaries(text, graphemeClusterBoundaries(text), `boundary invariants for ${JSON.stringify(text)}`);
  }
});
