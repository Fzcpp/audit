import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGraphemeTracker,
  graphemeClusterBoundaries,
  splitGraphemeClusters,
} from '../../src/air-font/grapheme-break.mjs';

// Reference implementation of the original for..of + codePointAt hot path
// (allocates one string per code point). The code-unit scanner in
// src/air-font/grapheme-break.mjs must return identical boundaries/clusters
// for every input, including lone surrogates and malformed pairs.
function referenceBoundaries(text) {
  if (text === null || text === undefined || text === '') return [];
  const feed = createGraphemeTracker();
  const boundaries = [0];
  let index = 0;
  for (const ch of text) {
    if (!feed(ch.codePointAt(0)) && index > 0) boundaries.push(index);
    index += ch.length;
  }
  if (index > 0) boundaries.push(index);
  return boundaries;
}

function referenceClusters(text) {
  if (text === null || text === undefined || text === '') return [];
  const feed = createGraphemeTracker();
  const clusters = [];
  let start = 0;
  let index = 0;
  for (const ch of text) {
    if (!feed(ch.codePointAt(0)) && index > start) {
      clusters.push(text.slice(start, index));
      start = index;
    }
    index += ch.length;
  }
  if (index > start) clusters.push(text.slice(start, index));
  return clusters;
}

function assertMatchesReference(text, label) {
  assert.deepEqual(graphemeClusterBoundaries(text), referenceBoundaries(text), `${label}: boundaries`);
  assert.deepEqual(splitGraphemeClusters(text), referenceClusters(text), `${label}: clusters`);
}

test('graphemeClusterBoundaries: 基本断点语义与簇切分一致', () => {
  assert.deepEqual(graphemeClusterBoundaries('abc'), [0, 1, 2, 3]);
  // CRLF 不拆（GB3）
  assert.deepEqual(graphemeClusterBoundaries('a\r\nb'), [0, 1, 3, 4]);
  // 组合记号并入前簇（GB9）
  assert.deepEqual(graphemeClusterBoundaries('e\u0301x'), [0, 2, 3]);
  // ZWJ 表情序列整体成簇（GB11）
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
  assert.deepEqual(graphemeClusterBoundaries(family), [0, family.length]);
  // 区域指示符成对（GB12/GB13）
  assert.deepEqual(graphemeClusterBoundaries('\u{1F1E8}\u{1F1F3}\u{1F1FA}'), [0, 4, 6]);
  for (const s of ['abc', 'a\r\nb', 'e\u0301x', family, '\u{1F1E8}\u{1F1F3}\u{1F1FA}']) {
    assert.equal(splitGraphemeClusters(s).join(''), s);
    const b = graphemeClusterBoundaries(s);
    assert.equal(b[0], 0);
    assert.equal(b[b.length - 1], s.length);
    assert.deepEqual(splitGraphemeClusters(s), b.slice(1).map((end, i) => s.slice(b[i], end)));
  }
});

test('graphemeClusterBoundaries: 空值与非字符串入参行为不变', () => {
  assert.deepEqual(graphemeClusterBoundaries(''), []);
  assert.deepEqual(graphemeClusterBoundaries(null), []);
  assert.deepEqual(graphemeClusterBoundaries(undefined), []);
  assert.throws(() => graphemeClusterBoundaries(42), TypeError);
  assert.throws(() => graphemeClusterBoundaries({}), TypeError);
  // 空串返回的数组互不共享
  const a = graphemeClusterBoundaries('');
  const b = graphemeClusterBoundaries('');
  assert.notEqual(a, b);
});

test('graphemeClusterBoundaries: 相同内容命中 memo 且每次返回独立拷贝', () => {
  const text = 'x\u0301\u{1F600}y';
  const expected = [0, 2, 4, 5];
  const first = graphemeClusterBoundaries(text);
  assert.deepEqual(first, expected);

  // 篡改一次返回数组不得影响后续调用
  first.push(999);
  first[0] = -1;
  first.length = 0;

  const second = graphemeClusterBoundaries(text);
  assert.deepEqual(second, expected);
  assert.notEqual(second, first);
  assert.notEqual(second, graphemeClusterBoundaries(text));

  // 缓存命中的两次调用互相独立
  const third = graphemeClusterBoundaries(text);
  third.splice(1, 1);
  assert.deepEqual(graphemeClusterBoundaries(text), expected);
});

test('graphemeClusterBoundaries: 字符串内容作键（同内容不同实例共享，不同内容隔离）', () => {
  const s1 = ['a', 'b', '\u{1F600}'].join('');
  const s2 = 'ab\u{1F600}';
  assert.deepEqual(graphemeClusterBoundaries(s1), [0, 1, 2, 4]);
  assert.deepEqual(graphemeClusterBoundaries(s2), [0, 1, 2, 4]);
  assert.deepEqual(graphemeClusterBoundaries('ab\u{1F600}!'), [0, 1, 2, 4, 5]);
  assert.deepEqual(graphemeClusterBoundaries('ab\u{1F600}'), [0, 1, 2, 4]);
});

test('graphemeClusterBoundaries: 超过上限后仍保持正确结果（有界淘汰）', () => {
  const keys = [];
  for (let i = 0; i < 600; i++) {
    const a = String.fromCharCode(97 + Math.floor(i / 26) % 26);
    const b = String.fromCharCode(97 + i % 26);
    const key = 'k' + a + b + '\u0301z';
    keys.push(key);
    assert.deepEqual(graphemeClusterBoundaries(key), [0, 1, 2, 4, 5]);
  }
  for (const i of [0, 1, 255, 256, 300, 599]) {
    assert.deepEqual(graphemeClusterBoundaries(keys[i]), [0, 1, 2, 4, 5]);
  }
});

test('graphemeClusterBoundaries: 长文本重复调用结果稳定', () => {
  const text = '\u{1F469}\u200D\u{1F4BB}Hello e\u0301 \u{1F1E8}\u{1F1F3}\r\n'.repeat(20);
  const base = graphemeClusterBoundaries(text);
  assert.ok(base.length > 20);
  assert.equal(base[base.length - 1], text.length);
  for (let i = 0; i < 5; i++) {
    const again = graphemeClusterBoundaries(text);
    assert.deepEqual(again, base);
    assert.notEqual(again, base);
  }
});

test('scan hotpath: code-unit scan matches for..of reference on surrogate and cluster corpus', () => {
  const cases = [
    ['empty', ''],
    ['ascii', 'abc'],
    ['crlf', 'a\r\nb'],
    ['lone high at end', '\uD83D'],
    ['lone low alone', '\uDC00'],
    ['low then high', '\uDC00\uD83D'],
    ['low high low (repaired pair)', '\uDC00\uD83D\uDC00'],
    ['high high low', '\uD83D\uD83D\uDC00'],
    ['high low low', '\uD83D\uDC00\uDC00'],
    ['high non-low high low', '\uD83Da\uD83D\uDC00'],
    ['high at end after pair', 'x\uD83D\uDC00\uD83D'],
    ['pair then high', '\uD83D\uDC00\uD83D\uD83D\uDC00'],
    ['lone high plus combining mark', '\uD83D\u0301'],
    ['pair plus combining mark', '\u{1F600}\u0301'],
    ['max code point', '\u{10FFFF}'],
    ['emoji zwj family', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'],
    ['ep extend zwj ep', '\u{1F468}\u0301\u200D\u{1F469}'],
    ['ri single', '\u{1F1E8}'],
    ['ri pair', '\u{1F1E8}\u{1F1F3}'],
    ['ri triple', '\u{1F1E8}\u{1F1F3}\u{1F1FA}'],
    ['ri quad', '\u{1F1E8}\u{1F1F3}\u{1F1FA}\u{1F1F8}'],
    ['hangul jamo lv t', '\u1100\u1161\u11A8\u1100\uAC00\u11A8'],
    ['hangul syllables', '\uAC00\uAC01\uAC02'],
    ['devanagari conjunct', '\u0915\u094D\u0937'],
    ['prepend', '\u0600a\u06DD\u{1F600}'],
    ['soft hyphen and zwsp', 'a\u00ADb\u200Bc\u200Dd'],
    ['vs16 emoji', '\u2764\uFE0F\u263A\uFE0F'],
    ['controls', 'a\u0000b\u007Fc\u0085d\u2028e\uFEFFf'],
    ['mixed long', '\u{1F469}\u200D\u{1F4BB}Hello e\u0301 \u{1F1E8}\u{1F1F3}\r\n\uD83D'],
  ];
  for (const [label, text] of cases) assertMatchesReference(text, label);
});

test('scan hotpath: seeded fuzz over surrogate/interleaved code units matches reference', () => {
  const alphabet = [
    0x0041, 0x000D, 0x000A, 0x0301, 0x200D, 0x200C, 0x200B, 0xFE0F,
    0x0600, 0x0915, 0x094D, 0x0937, 0x1100, 0x1161, 0x11A8, 0xAC00,
    0xD83D, 0xDC00, 0xD83C, 0xDDE6, 0xDDE7, 0xDF00, 0xDBFF, 0xDFFF,
  ];
  let seed = 0x9e3779b9;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let iter = 0; iter < 1500; iter++) {
    const len = next() % 24;
    let text = '';
    for (let i = 0; i < len; i++) text += String.fromCharCode(alphabet[next() % alphabet.length]);
    const refB = referenceBoundaries(text);
    const actB = graphemeClusterBoundaries(text);
    assert.deepEqual(actB, refB, `iter ${iter}: boundaries for ${JSON.stringify(text)}`);
    const actC = splitGraphemeClusters(text);
    assert.deepEqual(actC, referenceClusters(text), `iter ${iter}: clusters for ${JSON.stringify(text)}`);
    assert.equal(actC.join(''), text, `iter ${iter}: clusters tile input`);
    if (text.length > 0) {
      assert.equal(actB[0], 0, `iter ${iter}: starts at 0`);
      assert.equal(actB[actB.length - 1], text.length, `iter ${iter}: ends at text.length`);
    }
  }
});
