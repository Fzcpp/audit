import test from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutText,
  applyTextTransform,
  isCjkCodePoint,
  isProhibitLineStart,
  isProhibitLineEnd,
} from '../../src/air-font/text-layout.mjs';
import {
  WHITE_SPACE,
  TEXT_ALIGN,
  TEXT_TRANSFORM,
} from '../../src/air-contracts/style-contract.mjs';

// 假 FontMetricsProvider：拉丁 10px、CJK 16px、空格 4px、标点 8px；ascent=12, descent=4, lineGap=0
function makeFakeProvider(overrides = {}) {
  const calls = [];
  return {
    calls,
    getAdvance(face, cp) {
      calls.push(['adv', face, cp]);
      if (overrides.advanceTable && overrides.advanceTable[cp] !== undefined) return overrides.advanceTable[cp];
      if (cp === 32) return 4;
      if (cp > 0x2e80) return 16;
      return 10;
    },
    getKern(face, a, b) {
      calls.push(['kern', face, a, b]);
      if (overrides.kern) return overrides.kern(a, b);
      return 0;
    },
    getMetrics(face) {
      calls.push(['metrics', face]);
      return overrides.metrics || { ascent: 12, descent: 4, lineGap: 0 };
    },
  };
}

function approx(actual, expected, eps = 1e-6, msg = '') {
  assert.ok(Math.abs(actual - expected) <= eps, `${msg} expected ${expected}, got ${actual}`);
}

test('layoutText returns required top-level and line/glyph contract fields', () => {
  const r = layoutText({
    text: 'ab',
    font: { family: 'F', sizePx: 16, weight: 400, style: 'normal' },
    lineHeightPx: 20,
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(r.text, 'ab');
  assert.equal(r.originalText, 'ab');
  assert.deepEqual(r.rect, { width: 20, height: 20 });
  assert.equal(r.glyphCount, 2);
  assert.equal(r.lines.length, 1);
  const line = r.lines[0];
  assert.equal(line.text, 'ab');
  assert.equal(line.width, 20);
  assert.equal(line.height, 20);
  assert.equal(line.baselineY, 14); // (20 - (12+4))/2 + 12 = 2 + 12 = 14
  assert.deepEqual(line.glyphs.map((g) => ({ codePoint: g.codePoint, advancePx: g.advancePx, x: g.x, lineIndex: g.lineIndex })), [
    { codePoint: 97, advancePx: 10, x: 0, lineIndex: 0 },
    { codePoint: 98, advancePx: 10, x: 10, lineIndex: 0 },
  ]);
});

test('baselineY follows strict half-leading formula across multiple lines', () => {
  const r = layoutText({
    text: 'a b c',
    maxWidth: 10,
    font: { sizePx: 16 },
    lineHeightPx: 26,
    metricsProvider: makeFakeProvider({ metrics: { ascent: 12, descent: 4, lineGap: 0 } }),
  });
  assert.equal(r.lines.length, 3);
  // half-leading = (26 - (12 + 4)) / 2 = 5 → baseline = lineTop + 5 + 12
  assert.equal(r.lines[0].baselineY, 17);
  assert.equal(r.lines[1].baselineY, 43);
  assert.equal(r.lines[2].baselineY, 69);
  assert.deepEqual(r.rect, { width: 10, height: 78 });
});

test('negative descender magnitude from provider is normalized to positive descent in formula', () => {
  const r = layoutText({
    text: 'a',
    font: { sizePx: 16 },
    lineHeightPx: 24,
    metricsProvider: makeFakeProvider({ metrics: { ascent: 12.8, descent: -3.2 } }),
  });
  // (24 - 16)/2 + 12.8 = 4 + 12.8 = 16.8
  approx(r.lines[0].baselineY, 16.8, 1e-9);
});

test('lineHeightPx defaults to natural font height when omitted or normal', () => {
  const provider = makeFakeProvider({ metrics: { ascent: 12, descent: 4, lineGap: 2, lineHeightPx: 18 } });
  const r = layoutText({ text: 'a', font: { sizePx: 16 }, metricsProvider: provider });
  assert.equal(r.lines[0].height, 18);
  // (18 - 16)/2 + 12 = 13
  approx(r.lines[0].baselineY, 13, 1e-9);
});

test('line breaks at spaces without leaving leading space on the next line', () => {
  const r = layoutText({
    text: 'hello world',
    font: { sizePx: 16 },
    maxWidth: 55,
    lineHeightPx: 20,
    metricsProvider: makeFakeProvider(),
  });
  assert.deepEqual(r.lines.map((l) => l.text), ['hello', 'world']);
  assert.deepEqual(r.lines.map((l) => l.width), [50, 50]);
  assert.equal(r.glyphCount, 10);
});

test('nowrap keeps soft break candidates on a single line and collapses newline like CSS normal', () => {
  const r = layoutText({
    text: 'hello world\nnext',
    font: { sizePx: 16 },
    maxWidth: 40,
    lineHeightPx: 18,
    whiteSpace: 'nowrap',
    metricsProvider: makeFakeProvider(),
  });
  assert.deepEqual(r.lines.map((l) => l.text), ['hello world next']);
  assert.equal(r.lines[0].width, 148);
  // CSS pre-wrap 保留空格但按 maxWidth 折行（hard break \n 也可经 pre-wrap 测试）
  const nowrapHard = layoutText({
    text: 'hello\u2028world',
    font: { sizePx: 16 },
    maxWidth: 40,
    whiteSpace: 'nowrap',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(nowrapHard.lines.length, 2);
});

test('normal collapses consecutive whitespace and newlines while pre preserves them', () => {
  const normal = layoutText({
    text: '  a   \t\n b  ',
    font: { sizePx: 16 },
    whiteSpace: 'normal',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(normal.lines.length, 1);
  assert.equal(normal.lines[0].text, 'a b');

  const pre = layoutText({
    text: '  a   \n b',
    font: { sizePx: 16 },
    whiteSpace: 'pre',
    metricsProvider: makeFakeProvider(),
  });
  assert.deepEqual(pre.lines.map((l) => l.text), ['  a   ', ' b']);
  assert.equal(pre.lines[0].width, 5 * 4 + 10); // 2 spaces + 'a' + 3 spaces = 5 spaces * 4 + 10 = 30
});

test('pre line breaks on newline even when maxWidth is small and does not wrap on width', () => {
  const r = layoutText({
    text: 'abcdef\nx',
    font: { sizePx: 16 },
    whiteSpace: 'pre',
    maxWidth: 15,
    lineHeightPx: 20,
    metricsProvider: makeFakeProvider(),
  });
  assert.deepEqual(r.lines.map((l) => l.text), ['abcdef', 'x']);
  assert.deepEqual(r.rect, { width: 60, height: 40 });
});

test('pre-wrap preserves spaces but wraps long lines at break opportunities', () => {
  const r = layoutText({
    text: 'aa bb cc',
    font: { sizePx: 16 },
    whiteSpace: 'pre-wrap',
    maxWidth: 35,
    lineHeightPx: 20,
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(r.lines.length >= 2, true);
  assert.equal(r.lines.map((l) => l.text).join('').replace(/\s+/g, ''), 'aabbcc');
});

test('pre-line preserves newline breaks, folds spaces, and still wraps when lines exceed maxWidth (CSS semantics)', () => {
  const r = layoutText({
    text: 'a   b\nc   d',
    font: { sizePx: 16 },
    whiteSpace: 'pre-line',
    maxWidth: 20,
    lineHeightPx: 20,
    metricsProvider: makeFakeProvider(),
  });
  // maxWidth=20 容不下 'a b'(24)，折成 a / b / c / d
  assert.deepEqual(r.lines.map((l) => l.text), ['a', 'b', 'c', 'd']);
  const r2 = layoutText({
    text: 'a   b\nc   d',
    font: { sizePx: 16 },
    whiteSpace: 'pre-line',
    maxWidth: 60,
    lineHeightPx: 20,
    metricsProvider: makeFakeProvider(),
  });
  assert.deepEqual(r2.lines.map((l) => l.text), ['a b', 'c d']);
  assert.deepEqual(r2.lines.map((l) => l.width), [24, 24]);
});

test('whiteSpace accepts numeric WHITE_SPACE enum values from air-contracts', () => {
  const r = layoutText({
    text: 'aaaa bbbb',
    font: { sizePx: 16 },
    whiteSpace: WHITE_SPACE.NOWRAP,
    textAlign: TEXT_ALIGN.LEFT,
    textTransform: TEXT_TRANSFORM.NONE,
    maxWidth: 20,
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0].text, 'aaaa bbbb');
});

test('CJK characters can break between any two ideographs within maxWidth', () => {
  const r = layoutText({
    text: '一二三四五六',
    font: { sizePx: 16 },
    maxWidth: 50,
    lineHeightPx: 20,
    metricsProvider: makeFakeProvider(),
  });
  assert.deepEqual(r.lines.map((l) => l.text), ['一二三', '四五六']);
  assert.deepEqual(r.lines.map((l) => l.width), [48, 48]);
});

test('kinsoku forbids prohibited line-start punctuation (，。、；：！？）】』」》)', () => {
  const banned = ['，', '。', '、', '；', '：', '！', '？', '）', '】', '』', '」', '》'];
  for (const p of banned) {
    assert.equal(isProhibitLineStart(p.codePointAt(0)), true, `${p} must be line-start prohibited`);
    const r = layoutText({
      text: `你好${p}世界`,
      font: { sizePx: 16 },
      maxWidth: 32,
      lineHeightPx: 20,
      metricsProvider: makeFakeProvider(),
    });
    for (const l of r.lines) {
      assert.notEqual(l.text[0], p, `line must not start with ${p} for text 你好${p}世界: ${JSON.stringify(r.lines.map((x) => x.text))}`);
    }
    // 中文逗号紧跟在“好”后面，不能出现第一行只有“你好”而第二行以“，”开头的情况
    assert.notEqual(r.lines[0].text, '你好', `line1 should pull prohibited punctuation with it: ${JSON.stringify(r.lines.map((x) => x.text))}`);
  }
});

test('kinsoku forbids prohibited line-end opening brackets (（【「『《)', () => {
  const banned = ['（', '【', '「', '『', '《'];
  for (const b of banned) {
    assert.equal(isProhibitLineEnd(b.codePointAt(0)), true, `${b} must be line-end prohibited`);
    const r = layoutText({
      text: `字${b}字尾`,
      font: { sizePx: 16 },
      maxWidth: 32,
      lineHeightPx: 20,
      metricsProvider: makeFakeProvider(),
    });
    assert.notEqual(r.lines[0].text, `字${b}`, `line must not end with ${b}: ${JSON.stringify(r.lines.map((x) => x.text))}`);
  }
});

test('mixed CJK and Latin text can break at CJK boundaries and spaces', () => {
  const r = layoutText({
    text: '你好abc世界',
    font: { sizePx: 16 },
    maxWidth: 45,
    metricsProvider: makeFakeProvider(),
  });
  assert.ok(r.lines.length >= 2);
  const joined = r.lines.map((l) => l.text).join('');
  assert.equal(joined.replace(/\s+/g, ''), '你好abc世界');
});

test('long unbreakable Latin word overflows width as a whole instead of splitting mid-word in normal mode', () => {
  const r = layoutText({
    text: 'hello',
    font: { sizePx: 16 },
    maxWidth: 25,
    whiteSpace: 'normal',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0].text, 'hello');
  assert.equal(r.lines[0].width, 50);
});

test('letterSpacing adds to per-character step advance and line width', () => {
  const r = layoutText({
    text: 'abc',
    font: { sizePx: 16 },
    letterSpacing: 2.5,
    metricsProvider: makeFakeProvider(),
  });
  // 每个字符步进 = advance + letterSpacing（仓内 L1 约定）
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [12.5, 12.5, 12.5]);
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.x), [0, 12.5, 25]);
  assert.equal(r.lines[0].width, 37.5);
  assert.equal(r.rect.width, 37.5);
});

test('negative letterSpacing reduces per-character step', () => {
  const r = layoutText({
    text: 'abcd',
    font: { sizePx: 16 },
    letterSpacing: -2,
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(r.lines[0].width, 32); // 4*(10-2) = 32
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.x), [0, 8, 16, 24]);
});

test('getKern is applied between adjacent characters in the same line and resets across line breaks', () => {
  const provider = makeFakeProvider({
    kern: (a, b) => (a === 65 && b === 86 ? -2 : 0),
  });
  const r = layoutText({
    text: 'AV AV',
    font: { sizePx: 16 },
    maxWidth: 22,
    metricsProvider: provider,
  });
  assert.equal(r.lines.length, 2);
  assert.equal(r.lines[0].text, 'AV');
  assert.equal(r.lines[0].width, 18); // 10 + (10 - 2) = 18
  // 换行后下一行首字不应有跨行 kern
  assert.equal(r.lines[1].glyphs[0].advancePx, 10);
});

test('textAlign center and right offset line glyphs and line.x consistently', () => {
  const c = layoutText({
    text: 'a\nbbbb',
    font: { sizePx: 16 },
    textAlign: 'center',
    whiteSpace: 'pre',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(c.lines[0].x, 15);
  assert.equal(c.lines[0].glyphs[0].x, 15);
  assert.equal(c.lines[1].x, 0);
  assert.equal(c.rect.width, 40);

  const rr = layoutText({
    text: 'a\nbbbb',
    font: { sizePx: 16 },
    textAlign: 'right',
    whiteSpace: 'pre',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(rr.lines[0].x, 30);
  assert.equal(rr.lines[0].glyphs[0].x, 30);
  assert.equal(rr.rect.width, 40);
});

test('textAlign center/right with finite maxWidth aligns within the maxWidth constraint box', () => {
  const c = layoutText({
    text: 'ab',
    maxWidth: 100,
    font: { sizePx: 16 },
    textAlign: 'center',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(c.lines[0].glyphs[0].x, 40);
  assert.equal(c.rect.width, 100);

  const r = layoutText({
    text: 'ab',
    maxWidth: 100,
    font: { sizePx: 16 },
    textAlign: 'right',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(r.lines[0].glyphs[0].x, 80);
  assert.equal(r.rect.width, 100);
});

test('textAlign center/right with explicit options.width aligns relative to container width', () => {
  const r = layoutText({
    text: 'ab\ncd',
    width: 100,
    font: { sizePx: 16 },
    whiteSpace: 'pre',
    textAlign: 'center',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(r.rect.width, 100);
  assert.equal(r.lines[0].glyphs[0].x, 40);

  const r2 = layoutText({
    text: 'ab',
    width: 100,
    font: { sizePx: 16 },
    textAlign: 'right',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(r2.lines[0].glyphs[0].x, 80);
});

test('textAlign numeric enum values from TEXT_ALIGN are honoured', () => {
  const r = layoutText({
    text: 'a',
    width: 40,
    font: { sizePx: 16 },
    textAlign: TEXT_ALIGN.RIGHT,
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(r.lines[0].glyphs[0].x, 30);
});

test('textTransform uppercase/lowercase/capitalize render visualText and line.text but preserve result.text', () => {
  const orig = 'hello World abc';
  const up = layoutText({
    text: orig,
    font: { sizePx: 16 },
    textTransform: 'uppercase',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(up.text, orig);
  assert.equal(up.originalText, orig);
  assert.equal(up.visualText, 'HELLO WORLD ABC');
  assert.equal(up.lines[0].text, 'HELLO WORLD ABC');
  assert.equal(up.lines[0].glyphs[0].codePoint, 'H'.codePointAt(0));

  const lo = layoutText({
    text: 'HeLLo',
    font: { sizePx: 16 },
    textTransform: 'lowercase',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(lo.text, 'HeLLo');
  assert.equal(lo.lines[0].text, 'hello');

  const cap = applyTextTransform('hello world-foo', 'capitalize');
  assert.equal(cap, 'Hello World-Foo');
  assert.equal(applyTextTransform('abc', TEXT_TRANSFORM.NONE), 'abc');
});

test('astral plane code points (emoji / CJK Ext-B) are handled as whole code points not split surrogates', () => {
  const r = layoutText({
    text: '😀😃',
    font: { sizePx: 16 },
    maxWidth: 12,
    lineHeightPx: 20,
    metricsProvider: {
      getAdvance: (face, cp) => (cp > 0xffff ? 20 : 10),
      getMetrics: () => ({ ascent: 12, descent: 4 }),
    },
  });
  assert.equal(r.lines.length, 2);
  assert.equal(r.lines[0].glyphs.length, 1);
  assert.equal(r.lines[0].glyphs[0].codePoint, 0x1f600);
  assert.equal(r.lines[1].glyphs[0].codePoint, 0x1f603);
  assert.equal(r.glyphCount, 2);
});

test('combining marks are never separated onto a new line away from their base character', () => {
  const r = layoutText({
    text: 'a\u0301中',
    font: { sizePx: 16 },
    maxWidth: 20,
    metricsProvider: {
      getAdvance: (face, cp) => (cp === 0x0301 ? 0 : (cp > 0x2e80 ? 16 : 10)),
      getMetrics: () => ({ ascent: 12, descent: 4 }),
    },
  });
  assert.equal(r.lines[0].text, 'a\u0301');
  assert.equal(r.lines[1].text, '中');
});

test('empty and whitespace-only text produce valid non-crashing line structures', () => {
  const empty = layoutText({ text: '', font: { sizePx: 16 }, lineHeightPx: 24, metricsProvider: makeFakeProvider() });
  assert.equal(empty.lines.length, 1);
  assert.equal(empty.lines[0].text, '');
  assert.equal(empty.lines[0].glyphs.length, 0);
  assert.equal(empty.glyphCount, 0);
  assert.equal(empty.lines[0].baselineY, 12 + (24 - 16) / 2);
  assert.equal(empty.rect.height, 24);

  const spaces = layoutText({ text: '   ', font: { sizePx: 16 }, whiteSpace: 'normal', metricsProvider: makeFakeProvider() });
  assert.equal(spaces.lines.length, 1);
  assert.equal(spaces.lines[0].text, '');
});

test('trailing newline in pre produces trailing empty line', () => {
  const r = layoutText({ text: 'a\n', font: { sizePx: 16 }, whiteSpace: 'pre', metricsProvider: makeFakeProvider() });
  assert.equal(r.lines.length, 2);
  assert.equal(r.lines[0].text, 'a');
  assert.equal(r.lines[1].text, '');
});

test('metricsProvider getAdvance(face, cp) receives font descriptor face with family/sizePx/weight/style', () => {
  const seenFaces = [];
  const provider = {
    getAdvance(face, cp) {
      seenFaces.push(face);
      return face.sizePx * 0.5 + (cp === 32 ? 0 : 1);
    },
    getMetrics(face) {
      return { ascent: face.sizePx * 0.8, descent: face.sizePx * 0.2 };
    },
  };
  layoutText({
    text: 'ab',
    font: { family: 'MyFont', sizePx: 20, weight: 700, style: 'italic' },
    metricsProvider: provider,
  });
  assert.equal(seenFaces[0].family, 'MyFont');
  assert.equal(seenFaces[0].sizePx, 20);
  assert.equal(seenFaces[0].weight, 700);
  assert.equal(seenFaces[0].style, 'italic');
});

test('layoutText throws TypeError if metricsProvider is missing (never falls back to canvas measureText)', () => {
  assert.throws(() => layoutText({ text: 'abc', font: { sizePx: 16 } }), /metricsProvider/);
});

test('isCjkCodePoint covers CJK ideographs and kana and excludes ASCII', () => {
  assert.equal(isCjkCodePoint('中'.codePointAt(0)), true);
  assert.equal(isCjkCodePoint('あ'.codePointAt(0)), true);
  assert.equal(isCjkCodePoint('한'.codePointAt(0)), true);
  assert.equal(isCjkCodePoint('A'.codePointAt(0)), false);
});

// ---------- P1-1 回归：软折行禁则不丢字 + glyph.char 恒定义 ----------

function stripWhitespace(s) {
  let out = '';
  for (const ch of s) if (!/\s/.test(ch)) out += ch;
  return out;
}

function assertGlyphInvariants(result, label = '') {
  let totalGlyphs = 0;
  for (let li = 0; li < result.lines.length; li += 1) {
    const line = result.lines[li];
    assert.equal(line.lineIndex, li, `${label} lineIndex`);
    assert.equal(line.text, line.glyphs.map((g) => g.char).join(''), `${label} line.text must equal glyph chars`);
    let widthSum = 0;
    for (let gi = 0; gi < line.glyphs.length; gi += 1) {
      const g = line.glyphs[gi];
      assert.equal(typeof g.char, 'string', `${label} glyph char must be a string`);
      assert.equal(g.char, String.fromCodePoint(g.codePoint), `${label} glyph char must match codePoint ${g.codePoint}`);
      assert.equal(g.lineIndex, li, `${label} glyph lineIndex`);
      if (gi > 0) {
        const prev = line.glyphs[gi - 1];
        assert.ok(Math.abs((g.x - prev.x) - prev.advancePx) < 1e-6, `${label} glyph x progression`);
      }
      widthSum += g.advancePx;
    }
    assert.ok(Math.abs(line.width - widthSum) < 1e-6, `${label} line.width must equal sum(advancePx)`);
    totalGlyphs += line.glyphs.length;
  }
  assert.equal(result.glyphCount, totalGlyphs, `${label} glyphCount`);
  assert.equal(result.rect.height, result.lines.length * result.lineHeightPx, `${label} rect.height`);
}

test('P1-1: soft wrap never deletes punctuation before prohibited line-start after a space', () => {
  const cases = [
    { text: '你好 ，世界', maxWidth: 36, mustContain: ['，'], expectedLines: ['你好 ，', '世界'] },
    { text: 'hello , world', maxWidth: 40, mustContain: [','], expectedLines: ['hello ,', 'world'] },
    { text: '你好 。世界', maxWidth: 40, mustContain: ['。'], expectedLines: ['你好 。', '世界'] },
    { text: '你好 ，。世界', maxWidth: 36, mustContain: ['，', '。'], expectedLines: ['你好 ，。', '世界'] },
  ];
  for (const c of cases) {
    const r = layoutText({
      text: c.text,
      maxWidth: c.maxWidth,
      font: { sizePx: 16 },
      lineHeightPx: 20,
      metricsProvider: makeFakeProvider(),
    });
    assert.deepEqual(r.lines.map((l) => l.text), c.expectedLines, `lines for ${c.text}`);
    const joinedText = r.lines.map((l) => l.text).join('');
    const joinedGlyphs = r.lines.flatMap((l) => l.glyphs.map((g) => g.char)).join('');
    assert.equal(joinedGlyphs, joinedText, 'glyph chars must reconstruct line texts');
    for (const ch of c.mustContain) {
      assert.ok(joinedText.includes(ch), `punctuation ${ch} must be preserved for ${c.text}, got ${JSON.stringify(r.lines.map((l) => l.text))}`);
    }
    assert.equal(stripWhitespace(joinedText), stripWhitespace(c.text), `non-whitespace characters preserved for ${c.text}`);
    assertGlyphInvariants(r, c.text);
  }
});

test('P1-1: every output glyph has char === String.fromCodePoint(codePoint) including astral code points', () => {
  const r = layoutText({
    text: 'A😀中',
    font: { sizePx: 16 },
    metricsProvider: makeFakeProvider(),
  });
  const glyphs = r.lines[0].glyphs;
  assert.deepEqual(glyphs.map((g) => g.codePoint), [65, 128512, 20013]);
  assert.deepEqual(glyphs.map((g) => g.char), ['A', '😀', '中']);
  for (const g of glyphs) {
    assert.equal(g.char, String.fromCodePoint(g.codePoint));
    assert.equal(typeof g.char, 'string');
  }
  assertGlyphInvariants(r, 'A😀中');
});

test('P1-1 fuzz: joining lines and glyphs preserves all non-collapsed characters across whitespace modes', () => {
  const makeRng = (seed) => {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const alphabet = ['你', '好', '世', '界', '中', 'a', 'b', 'c', ' ', ' ', '，', '。', '、', '！', '(', ')', '\n', '\t', '😀', 'é', '.'];
  const modes = ['normal', 'pre-wrap', 'pre-line', 'pre', 'nowrap'];
  const maxWidths = [8, 20, 36, 50, 100, Infinity];
  const spacings = [0, 2, -1, 0.5];
  const aligns = ['left', 'center', 'right'];
  const provider = makeFakeProvider();
  const rng = makeRng(514514);
  for (const mode of modes) {
    for (let iter = 0; iter < 160; iter += 1) {
      const len = Math.floor(rng() * 36);
      let text = '';
      for (let k = 0; k < len; k += 1) text += alphabet[Math.floor(rng() * alphabet.length)];
      const maxWidth = maxWidths[Math.floor(rng() * maxWidths.length)];
      const letterSpacing = spacings[Math.floor(rng() * spacings.length)];
      const textAlign = aligns[Math.floor(rng() * aligns.length)];
      const r = layoutText({
        text,
        font: { sizePx: 16 },
        whiteSpace: mode,
        maxWidth,
        letterSpacing,
        textAlign,
        lineHeightPx: 20,
        metricsProvider: provider,
      });
      const label = `mode=${mode} iter=${iter} text=${JSON.stringify(text)} maxWidth=${maxWidth}`;
      assertGlyphInvariants(r, label);
      assert.ok(r.lines.length >= 1, `${label} at least one line`);
      const normalized = text.replace(/\r\n?/g, '\n');
      const joined = r.lines.map((l) => l.text).join('');
      if (mode === 'pre') {
        assert.equal(r.lines.map((l) => l.text).join('\n'), normalized, `${label} pre preserves all characters and newlines`);
      } else if (mode === 'pre-wrap') {
        assert.equal(joined, normalized.replace(/\n/g, ''), `${label} pre-wrap preserves all characters`);
      } else {
        assert.equal(stripWhitespace(joined), stripWhitespace(normalized), `${label} preserves all non-whitespace characters`);
      }
      if (mode === 'normal') {
        for (let li = 1; li < r.lines.length; li += 1) {
          const t = r.lines[li].text;
          if (t.length > 0) {
            assert.equal(isProhibitLineStart(t.codePointAt(0)), false, `${label} line ${li} must not start with prohibited punctuation: ${JSON.stringify(t)}`);
          }
        }
      }
    }
  }
});

// ---------- P2-1 回归：WHITE_SPACE 枚举 / tab / 硬换行计数 / letterSpacing / lineHeightPx ----------

test('P2-1.1: all numeric WHITE_SPACE enum values 0..4 map to the correct mode', () => {
  const expectedModes = {
    [WHITE_SPACE.NORMAL]: 'normal',
    [WHITE_SPACE.NOWRAP]: 'nowrap',
    [WHITE_SPACE.PRE]: 'pre',
    [WHITE_SPACE.PRE_WRAP]: 'pre-wrap',
    [WHITE_SPACE.PRE_LINE]: 'pre-line',
  };
  assert.deepEqual(Object.keys(expectedModes).map(Number).sort(), [0, 1, 2, 3, 4]);
  const sample = 'a   b\nc';
  for (const [numericValue, mode] of Object.entries(expectedModes)) {
    const r = layoutText({
      text: sample,
      font: { sizePx: 16 },
      whiteSpace: Number(numericValue),
      maxWidth: 300,
      lineHeightPx: 20,
      metricsProvider: makeFakeProvider(),
    });
    assert.equal(r.whiteSpace, mode, `WHITE_SPACE ${numericValue} must map to ${mode}`);
    if (mode === 'normal') {
      assert.deepEqual(r.lines.map((l) => l.text), ['a b c']);
    } else if (mode === 'nowrap') {
      assert.deepEqual(r.lines.map((l) => l.text), ['a b c']);
      assert.equal(r.lines.length, 1);
    } else if (mode === 'pre') {
      assert.deepEqual(r.lines.map((l) => l.text), ['a   b', 'c']);
    } else if (mode === 'pre-wrap') {
      assert.deepEqual(r.lines.map((l) => l.text), ['a   b', 'c']);
      // pre-wrap 仍允许按 maxWidth 软折行
      const wrapped = layoutText({
        text: 'aa bb',
        font: { sizePx: 16 },
        whiteSpace: WHITE_SPACE.PRE_WRAP,
        maxWidth: 30,
        metricsProvider: makeFakeProvider(),
      });
      assert.ok(wrapped.lines.length >= 2, 'PRE_WRAP must wrap on width');
    } else if (mode === 'pre-line') {
      assert.deepEqual(r.lines.map((l) => l.text), ['a b', 'c']);
    }
  }
});

test('P2-1.2: tabs are preserved verbatim in pre and pre-wrap, not converted to spaces', () => {
  for (const ws of ['pre', 'pre-wrap']) {
    const r = layoutText({
      text: 'a\tb',
      font: { sizePx: 16 },
      whiteSpace: ws,
      lineHeightPx: 20,
      metricsProvider: makeFakeProvider(),
    });
    assert.equal(r.lines.length, 1);
    assert.equal(r.lines[0].text, 'a\tb', `${ws} line text must keep tab`);
    assert.deepEqual(r.lines[0].glyphs.map((g) => g.codePoint), [97, 9, 98]);
    assert.deepEqual(r.lines[0].glyphs.map((g) => g.char), ['a', '\t', 'b']);
    assert.equal(r.lines[0].glyphs[1].advancePx, 10); // fake provider: cp 9 (not 32) -> 10
    assertGlyphInvariants(r, ws);
  }
  // normal / pre-line 折叠 tab 为空格
  const normal = layoutText({ text: 'a\tb', font: { sizePx: 16 }, whiteSpace: 'normal', metricsProvider: makeFakeProvider() });
  assert.equal(normal.lines[0].text, 'a b');
  assert.deepEqual(normal.lines[0].glyphs.map((g) => g.codePoint), [97, 32, 98]);
  const preLine = layoutText({ text: 'a\tb', font: { sizePx: 16 }, whiteSpace: 'pre-line', metricsProvider: makeFakeProvider() });
  assert.equal(preLine.lines[0].text, 'a b');
  assert.deepEqual(preLine.lines[0].glyphs.map((g) => g.codePoint), [97, 32, 98]);
});

test('P2-1.3: hard-break terminated lines are counted for pre / pre-wrap / pre-line', () => {
  for (const ws of ['pre', 'pre-wrap', 'pre-line']) {
    const nl = layoutText({ text: '\n', font: { sizePx: 16 }, whiteSpace: ws, lineHeightPx: 20, metricsProvider: makeFakeProvider() });
    assert.deepEqual(nl.lines.map((l) => l.text), ['', ''], `${ws} "\\n" => 2 lines`);
    assert.equal(nl.rect.height, 40, `${ws} "\\n" rect.height`);

    const aNN = layoutText({ text: 'a\n\n', font: { sizePx: 16 }, whiteSpace: ws, lineHeightPx: 20, metricsProvider: makeFakeProvider() });
    assert.deepEqual(aNN.lines.map((l) => l.text), ['a', '', ''], `${ws} "a\\n\\n" => 3 lines`);
    assert.equal(aNN.rect.height, 60, `${ws} "a\\n\\n" rect.height`);

    const NN = layoutText({ text: '\n\n', font: { sizePx: 16 }, whiteSpace: ws, lineHeightPx: 20, metricsProvider: makeFakeProvider() });
    assert.deepEqual(NN.lines.map((l) => l.text), ['', '', ''], `${ws} "\\n\\n" => 3 lines`);
    assert.equal(NN.rect.height, 60, `${ws} "\\n\\n" rect.height`);

    const aN = layoutText({ text: 'a\n', font: { sizePx: 16 }, whiteSpace: ws, lineHeightPx: 20, metricsProvider: makeFakeProvider() });
    assert.deepEqual(aN.lines.map((l) => l.text), ['a', ''], `${ws} "a\\n" => 2 lines`);
  }
  // pre-line 尾随仅可折叠空格仍保留被硬换行开启的空行
  const trailingSpaces = layoutText({ text: 'a\n   ', font: { sizePx: 16 }, whiteSpace: 'pre-line', lineHeightPx: 20, metricsProvider: makeFakeProvider() });
  assert.deepEqual(trailingSpaces.lines.map((l) => l.text), ['a', '']);
  const onlySpacesBeforeNl = layoutText({ text: '   \n   ', font: { sizePx: 16 }, whiteSpace: 'pre-line', lineHeightPx: 20, metricsProvider: makeFakeProvider() });
  assert.deepEqual(onlySpacesBeforeNl.lines.map((l) => l.text), ['', '']);
});

test('P2-1.4: letterSpacing is applied uniformly to all glyph advances including spaces inside a line', () => {
  const r = layoutText({
    text: 'a b',
    font: { sizePx: 16 },
    letterSpacing: 5,
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(r.lines.length, 1);
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [15, 9, 15]);
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.x), [0, 15, 24]);
  assert.equal(r.lines[0].width, 39);
  assert.equal(r.rect.width, 39);
});

test('P2-1.5: lineHeightPx is strictly pixels; unitless multiplier only applies to lineHeight', () => {
  const px = layoutText({
    text: 'a',
    font: { sizePx: 16 },
    lineHeightPx: 2,
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(px.lineHeightPx, 2);
  assert.equal(px.lines[0].height, 2);
  assert.equal(px.rect.height, 2);
  // baseline = 0 + (2 - 16)/2 + 12 = 5
  assert.equal(px.lines[0].baselineY, 5);

  const mult = layoutText({
    text: 'a',
    font: { sizePx: 16 },
    lineHeight: 2,
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(mult.lineHeightPx, 32);
  assert.equal(mult.lines[0].height, 32);
  assert.equal(mult.rect.height, 32);

  // 字符串 px 单位同样不做倍数魔法
  const pxStr = layoutText({
    text: 'a',
    font: { sizePx: 16 },
    lineHeightPx: '2px',
    metricsProvider: makeFakeProvider(),
  });
  assert.equal(pxStr.lineHeightPx, 2);
});

// ---------- 复评 r2 回归：硬换行段内软折行（P1-1）+ 禁则拉回遇硬换行（P1-2） ----------

test('P1-1 r2: hard-break terminated paragraphs soft-wrap identically to unterminated text', () => {
  const cases = [
    { text: 'hello world here', maxWidth: 40, preLine: ['hello', 'world', 'here'], preWrap: ['hello ', 'world ', 'here'] },
    { text: 'abc defghijkl mnopq', maxWidth: 40, preLine: ['abc', 'defghijkl', 'mnopq'], preWrap: ['abc ', 'defghijkl ', 'mnopq'] },
    { text: '你好世界你好世界', maxWidth: 36, preLine: ['你好', '世界', '你好', '世界'], preWrap: ['你好', '世界', '你好', '世界'] },
    { text: 'a b c d e f g', maxWidth: 30, preLine: ['a b', 'c d', 'e f', 'g'], preWrap: ['a b ', 'c d ', 'e f ', 'g'] },
  ];
  for (const ws of ['pre-line', 'pre-wrap']) {
    for (const c of cases) {
      const expected = ws === 'pre-line' ? c.preLine : c.preWrap;
      const opts = { whiteSpace: ws, maxWidth: c.maxWidth, font: { sizePx: 16 }, lineHeightPx: 20, metricsProvider: makeFakeProvider() };
      const label = `${ws} ${JSON.stringify(c.text)}`;

      const base = layoutText({ ...opts, text: c.text });
      assert.deepEqual(base.lines.map((l) => l.text), expected, `${label} base wraps`);
      assertGlyphInvariants(base, label);

      // 尾部硬换行：与未终止文本折行结果相同 + 恰好一个尾空行
      const trailing = layoutText({ ...opts, text: c.text + '\n' });
      assert.deepEqual(trailing.lines.map((l) => l.text), [...expected, ''], `${label}+\\n must wrap identically then one trailing empty line`);
      assert.deepEqual(trailing.lines.slice(0, expected.length).map((l) => l.width), base.lines.map((l) => l.width), `${label}+\\n widths`);
      assert.equal(trailing.rect.height, (expected.length + 1) * 20, `${label}+\\n rect.height`);
      assertGlyphInvariants(trailing, `${label}+\\n`);

      // 硬换行后接下一段：首段折行结果不变、下一段正常排版、无幻影空行
      const next = layoutText({ ...opts, text: c.text + '\nnext' });
      assert.deepEqual(next.lines.map((l) => l.text), [...expected, 'next'], `${label}+\\nnext`);
      assert.equal(next.rect.height, (expected.length + 1) * 20, `${label}+\\nnext rect.height`);
      assertGlyphInvariants(next, `${label}+\\nnext`);

      // 宽度约束：含内部可断点（多词）的行必须 <= maxWidth；单个不可断词（pre-wrap 含行尾空格）允许溢出
      for (const r of [base, trailing, next]) {
        for (const line of r.lines) {
          const trimmed = ws === 'pre-wrap' ? line.text.trimEnd() : line.text;
          if (trimmed.length > 0 && trimmed.includes(' ')) {
            assert.ok(line.width <= c.maxWidth + 1e-6, `${label} multi-word line ${JSON.stringify(line.text)} width ${line.width} exceeds ${c.maxWidth}`);
          }
        }
      }
    }
  }
});

test('P1-1 r2: every hard-break-delimited paragraph wraps independently and a fitting segment stays one line', () => {
  const text = 'hello world here\nabc defghijkl mnopq\nnext';
  const r = layoutText({ text, whiteSpace: 'pre-line', maxWidth: 40, font: { sizePx: 16 }, lineHeightPx: 20, metricsProvider: makeFakeProvider() });
  assert.deepEqual(r.lines.map((l) => l.text), ['hello', 'world', 'here', 'abc', 'defghijkl', 'mnopq', 'next']);
  assert.equal(r.rect.height, 7 * 20);
  for (const line of r.lines) {
    if (line.text.includes(' ')) assert.ok(line.width <= 40 + 1e-6, `multi-word line ${JSON.stringify(line.text)} width ${line.width}`);
  }
  assertGlyphInvariants(r, text);

  // 整段放得下时硬换行直接收为一行
  const fits = layoutText({ text: 'hello world\n', whiteSpace: 'pre-line', maxWidth: 200, font: { sizePx: 16 }, lineHeightPx: 20, metricsProvider: makeFakeProvider() });
  assert.deepEqual(fits.lines.map((l) => l.text), ['hello world', '']);
  assert.equal(fits.rect.height, 40);
  assertGlyphInvariants(fits, 'hello world\\n');
});

test('P1-2 r2: kinsoku pull-back before a hard break yields no phantom blank line', () => {
  const base = { font: { sizePx: 16 }, whiteSpace: 'pre-line', metricsProvider: makeFakeProvider() };

  // 单行 + 尾随硬换行：恰好 2 行（'你好 ，' + 尾空行），不是 3 行
  const single = layoutText({ ...base, text: '你好 ，\n', maxWidth: 36 });
  assert.equal(single.lineHeightPx, 16);
  assert.equal(single.lines.length, 2);
  assert.deepEqual(single.lines.map((l) => l.text), ['你好 ，', '']);
  assert.equal(single.rect.height, 32);
  assertGlyphInvariants(single, '你好 ，\\n');

  const singleLh20 = layoutText({ ...base, text: '你好 ，\n', maxWidth: 36, lineHeightPx: 20 });
  assert.deepEqual(singleLh20.lines.map((l) => l.text), ['你好 ，', '']);
  assert.equal(singleLh20.rect.height, 40);

  const cases = [
    { text: '你好 ，\n下一段', maxWidth: 36, expected: ['你好 ，', '下一', '段'] },
    { text: '你好 ， \n下一段', maxWidth: 36, expected: ['你好 ，', '下一', '段'] },
    { text: '你好 。\n下一段', maxWidth: 36, expected: ['你好 。', '下一', '段'] },
    { text: 'hello ,\nworld here', maxWidth: 40, expected: ['hello ,', 'world', 'here'] },
    { text: 'a ，\nbc', maxWidth: 14, expected: ['a ，', 'bc'] },
    { text: '你好 ，。\n世界', maxWidth: 36, expected: ['你好 ，。', '世界'] },
    { text: '你好 ，\n\n下一段', maxWidth: 36, expected: ['你好 ，', '', '下一', '段'] },
    { text: '你好 ，\n\n', maxWidth: 36, expected: ['你好 ，', '', ''] },
  ];
  const countEmpty = (res) => res.lines.filter((l) => l.text === '').length;
  for (const c of cases) {
    const r = layoutText({ ...base, text: c.text, maxWidth: c.maxWidth });
    assert.deepEqual(r.lines.map((l) => l.text), c.expected, `lines for ${JSON.stringify(c.text)}`);
    assert.equal(r.rect.height, c.expected.length * 16, `rect.height for ${JSON.stringify(c.text)}`);
    assert.equal(stripWhitespace(r.lines.map((l) => l.text).join('')), stripWhitespace(c.text), `non-whitespace preserved for ${JSON.stringify(c.text)}`);
    assertGlyphInvariants(r, c.text);
    // 幻影空行检测：空行数量必须与 maxWidth=Infinity 的硬换行段落结构一致
    const inf = layoutText({ ...base, text: c.text, maxWidth: Infinity });
    assert.equal(countEmpty(r), countEmpty(inf), `empty-line count for ${JSON.stringify(c.text)}`);
  }

  // 与 normal 折叠空白后的折行结果一致（reviewer 期望口径）
  const preLine = layoutText({ ...base, text: '你好 ，\n下一段', maxWidth: 36 });
  const normal = layoutText({ ...base, text: '你好 ，\n下一段', maxWidth: 36, whiteSpace: 'normal' });
  assert.deepEqual(preLine.lines.map((l) => l.text), normal.lines.map((l) => l.text));
});

test('P1 r2 fuzz: pre-line empty-line structure and width bounds hold across multi-paragraph text', () => {
  const makeRng = (seed) => {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  };
  const rng = makeRng(514515);
  const provider = makeFakeProvider();
  const countEmpty = (res) => res.lines.filter((l) => l.text === '').length;

  const alphabet = ['你', '好', '世', '界', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', ' ', ' ', '，', '。', '、', '！', '(', ')', ',', '.', '\n', '\n', '\t', '😀', 'é'];
  const maxWidths = [8, 20, 30, 36, 40, 50, 70, 100];
  const spacings = [0, 2, -1, 0.5];
  for (let iter = 0; iter < 500; iter += 1) {
    const len = Math.floor(rng() * 48);
    let text = '';
    for (let k = 0; k < len; k += 1) text += alphabet[Math.floor(rng() * alphabet.length)];
    const maxWidth = maxWidths[Math.floor(rng() * maxWidths.length)];
    const letterSpacing = spacings[Math.floor(rng() * spacings.length)];
    const opts = { text, font: { sizePx: 16 }, whiteSpace: 'pre-line', maxWidth, letterSpacing, lineHeightPx: 20, metricsProvider: provider };
    const fin = layoutText(opts);
    const inf = layoutText({ ...opts, maxWidth: Infinity });
    const label = `iter=${iter} text=${JSON.stringify(text)} maxWidth=${maxWidth} ls=${letterSpacing}`;
    assertGlyphInvariants(fin, label);
    const joined = (r) => stripWhitespace(r.lines.map((l) => l.text).join(''));
    assert.equal(joined(fin), joined(inf), `${label} non-whitespace preserved`);
    assert.equal(countEmpty(fin), countEmpty(inf), `${label} empty-line count must match hard-break structure; got ${JSON.stringify(fin.lines.map((l) => l.text))}`);
  }

  // 拉丁多词多行：宽于 maxWidth 的行只能是单个不可断词（不含内部空格）
  const words = ['a', 'bb', 'ccc', 'dddd', 'eeeee', 'ffffff', 'ggggggg', 'hhhhhhhh'];
  for (let iter = 0; iter < 200; iter += 1) {
    const nw = 1 + Math.floor(rng() * 10);
    const parts = [];
    for (let k = 0; k < nw; k += 1) parts.push(words[Math.floor(rng() * words.length)]);
    const text = parts.join(' ') + (rng() < 0.5 ? '\n' + parts.slice(0, 3).join(' ') : '');
    const maxWidth = 20 + Math.floor(rng() * 8) * 10;
    const r = layoutText({ text, font: { sizePx: 16 }, whiteSpace: 'pre-line', maxWidth, lineHeightPx: 20, metricsProvider: provider });
    const label = `latin iter=${iter} text=${JSON.stringify(text)} maxWidth=${maxWidth}`;
    assertGlyphInvariants(r, label);
    for (const line of r.lines) {
      if (line.width > maxWidth + 1e-6) {
        assert.equal(line.text.includes(' '), false, `${label} overflowing line must be a single token, got ${JSON.stringify(line.text)} (${line.width}px)`);
      }
    }
  }

  // CJK 无标点：多字形行必须 <= maxWidth（maxWidth >= 单字 16px）
  const cjk = ['你', '好', '世', '界', '中', '文', '测', '试', '排', '版'];
  for (let iter = 0; iter < 200; iter += 1) {
    const len = 1 + Math.floor(rng() * 30);
    let text = '';
    for (let k = 0; k < len; k += 1) text += cjk[Math.floor(rng() * cjk.length)];
    const maxWidth = [16, 20, 32, 36, 48, 64][Math.floor(rng() * 6)];
    const r = layoutText({ text, font: { sizePx: 16 }, whiteSpace: 'pre-line', maxWidth, lineHeightPx: 20, metricsProvider: provider });
    const label = `cjk iter=${iter} text=${JSON.stringify(text)} maxWidth=${maxWidth}`;
    assertGlyphInvariants(r, label);
    for (const line of r.lines) {
      if (line.glyphs.length > 1) assert.ok(line.width <= maxWidth + 1e-6, `${label} CJK line ${JSON.stringify(line.text)} width ${line.width} > ${maxWidth}`);
    }
  }
});

test('P1-1 r2: negative letterSpacing keeps selecting the last fitting opportunity (early-exit guard)', () => {
  // 步进含负值（letterSpacing = -12）：候选宽度非单调，后面的断点仍可能重新放得下，
  // 不能因为前一个候选超宽就提前结束扫描。
  const r = layoutText({
    text: '你好abc',
    font: { sizePx: 16 },
    whiteSpace: 'pre-line',
    maxWidth: 6,
    letterSpacing: -12,
    metricsProvider: makeFakeProvider(),
  });
  assert.deepEqual(r.lines.map((l) => l.text), ['你好abc']);
  assert.equal(r.lines[0].width, 2);
  assertGlyphInvariants(r, '你好abc');
});
