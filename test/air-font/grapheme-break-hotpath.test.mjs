import test from 'node:test';
import assert from 'node:assert/strict';
import { graphemeClusterBoundaries, splitGraphemeClusters } from '../../src/air-font/grapheme-break.mjs';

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
