import test from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutText,
  isProhibitLineStart,
  isProhibitLineEnd,
  LINE_BREAK_PROHIBIT_START,
  LINE_BREAK_PROHIBIT_END,
} from '../../src/air-font/text-layout.mjs';

// M1427: standard CSS line-break: normal / JIS X 4051 non-starter characters must
// be in the exported LINE_BREAK_PROHIBIT_START table (append-only extension of the
// pre-existing punctuation set) so isProhibitLineStart (used by the production
// font-engine layoutText line-breaking path) reports them, and no wrapped line
// starts with them. Behavioral output was already guarded internally for most
// via the UAX #14 NS predicate; this file pins both the exported table and the
// real layoutText breaks, and that every character is preserved exactly once.

const APPENDED = 'ー々ゝゞヽヾぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮゕゖヵヶ・';
const ORIGINAL_PREFIX = '，。、；：！？）】』」》〉〕〗〙〛｝］｡｣’”…％,.;:!?)]}%';

function makeProvider() {
  return {
    getAdvance(_face, cp) {
      if (cp === 0x20) return 8.8;
      if (cp >= 0x2e80) return 16;
      return 8.8;
    },
    getKern() { return 0; },
    getMetrics() { return { ascentPx: 14, descentPx: 4, lineGapPx: 0 }; },
  };
}

function layout(text, maxWidth, provider = makeProvider()) {
  return layoutText({
    text,
    font: { sizePx: 16 },
    lineHeightPx: 20,
    whiteSpace: 'normal',
    maxWidth,
    metricsProvider: provider,
  });
}

function lineTexts(result) {
  return result.lines.map((l) => l.text);
}

function assertCharsPreserved(result, source, label) {
  const joined = lineTexts(result).join('');
  // Normal-mode space trimming can only drop spaces at line boundaries; all
  // test sources below are space-free except the collapsible-space case, which
  // is asserted separately. Here the join must equal the source exactly.
  assert.equal(joined, source, `${label}: every character preserved in order, none dropped/duplicated`);
  assert.equal(result.glyphCount, Array.from(source).length, `${label}: glyphCount matches source`);
}

test('M1427 exported table is append-only and covers every non-starter', () => {
  assert.ok(LINE_BREAK_PROHIBIT_START.startsWith(ORIGINAL_PREFIX),
    'original characters kept in original order as a prefix (append-only)');
  assert.equal(LINE_BREAK_PROHIBIT_START.slice(ORIGINAL_PREFIX.length), APPENDED,
    'exact appended char list (Rust kernel kinsoku table must sync to this set)');
  assert.equal(new Set(Array.from(LINE_BREAK_PROHIBIT_START)).size, Array.from(LINE_BREAK_PROHIBIT_START).length,
    'no duplicate characters in the table');
  for (const ch of APPENDED) {
    assert.equal(isProhibitLineStart(ch.codePointAt(0)), true, `${ch} U+${ch.codePointAt(0).toString(16)} must be line-start prohibited`);
  }
  // String-char form is the same codePoint predicate; pin a couple explicitly.
  assert.equal(isProhibitLineStart('ー'.codePointAt(0)), true);
  assert.equal(isProhibitLineStart('ぁ'.codePointAt(0)), true);
  assert.equal(isProhibitLineStart('・'.codePointAt(0)), true);
});

test('M1427 pre-existing prohibit-start entries and ordinary characters unchanged', () => {
  for (const ch of ['。', '，', '）', '…', '、', '；', '：', '！', '？', '】', '」', '。', '%', ')', ']']) {
    assert.equal(isProhibitLineStart(ch.codePointAt(0)), true, `${ch} still line-start prohibited`);
  }
  for (const ch of ['あ', '日', '字', '中', '汉', 'a', '（', '【']) {
    assert.equal(isProhibitLineStart(ch.codePointAt(0)), false, `${ch} still allowed at line start`);
  }
});

test('M1427 LINE_BREAK_PROHIBIT_END unchanged', () => {
  assert.equal(LINE_BREAK_PROHIBIT_END, '（【「『《〈〔〖〘〚｛［｢‘“([{<');
  assert.equal(isProhibitLineEnd('（'.codePointAt(0)), true);
  assert.equal(isProhibitLineEnd('‘'.codePointAt(0)), true);
  assert.equal(isProhibitLineEnd('。'.codePointAt(0)), false);
  // Non-starters are not line-end prohibited.
  assert.equal(isProhibitLineEnd('ー'.codePointAt(0)), false);
  assert.equal(isProhibitLineEnd('ぁ'.codePointAt(0)), false);
});

test('M1427 control: ordinary hanzi at the same boundary DOES wrap before it', () => {
  // 5 x 16px hanzi = 80px fills the line exactly; the 6th hanzi starts line 2.
  const control = layout('汉汉汉汉汉中汉汉汉', 80);
  assert.deepEqual(lineTexts(control), ['汉汉汉汉汉', '中汉汉汉']);
  // Latin control: 10 x 8.8px = 88px fills the line; next hanzi starts line 2.
  const latinControl = layout('abcdefghij中klmn', 88);
  assert.deepEqual(lineTexts(latinControl), ['abcdefghij', '中klmn']);
});

test('M1427 no wrapped line starts with ー/々/small kana/・/ゝ at the boundary', () => {
  const cases = ['ー', '々', 'ぁ', 'ぃ', 'っ', 'ゃ', 'ゝ', 'ゞ', 'ァ', 'ィ', 'ッ', 'ャ', 'ヽ', 'ヾ', '・', 'ゕ', 'ヶ'];
  for (const ns of cases) {
    const source = `汉汉汉汉汉${ns}汉汉汉`;
    const r = layout(source, 80);
    const texts = lineTexts(r);
    for (let i = 1; i < texts.length; i += 1) {
      assert.notEqual(texts[i].codePointAt(0), ns.codePointAt(0),
        `${ns} must not start line ${i}: ${JSON.stringify(texts)}`);
    }
    assert.ok(texts.length >= 2 && texts.length <= 8, `${ns}: finite reasonable line count ${texts.length}`);
    assertCharsPreserved(r, source, `boundary ${ns}`);
    // The guarded break pulls the non-starter onto the previous line's successor
    // hanzi line (overflow) instead of starting a line with it.
    assert.deepEqual(texts, ['汉汉汉汉', `汉${ns}汉汉汉`], `${ns}: guarded outcome`);
  }
});

test('M1427 Latin context: break before ー is refused, ー carries to next chunk end without loss', () => {
  const source = 'abcdefghijーklmn';
  const r = layout(source, 88);
  const texts = lineTexts(r);
  assert.deepEqual(texts, ['abcdefghijー', 'klmn']);
  assertCharsPreserved(r, source, 'latin ー');
});

test('M1427 break AFTER a non-starter stays legal and lines stay finite', () => {
  const after = layout('汉汉ー汉汉汉', 80);
  const texts = lineTexts(after);
  assert.ok(texts.length >= 2, 'still wraps after the non-starter cluster');
  for (let i = 1; i < texts.length; i += 1) {
    assert.notEqual(texts[i].codePointAt(0), 'ー'.codePointAt(0), 'no line starts with ー');
  }
  assertCharsPreserved(after, '汉汉ー汉汉汉', 'break after ー');

  const small = layout('ゃき', 12);
  assert.deepEqual(lineTexts(small), ['ゃ', 'き']);

  const long = layout('汉汉汉汉汉ー汉汉汉汉汉ー汉汉汉', 80);
  for (const t of lineTexts(long)) {
    assert.notEqual(t.codePointAt(0), 'ー'.codePointAt(0), `no line starts with ー: ${JSON.stringify(lineTexts(long))}`);
  }
  assertCharsPreserved(long, '汉汉汉汉汉ー汉汉汉汉汉ー汉汉汉', 'long ー run');
});

test('M1427 kinsoku chain 字ぁ。 : neither ぁ nor 。 starts a line', () => {
  const source = '字字字字ぁ。字字字';
  const r = layout(source, 48);
  const texts = lineTexts(r);
  assert.deepEqual(texts, ['字字字', '字ぁ。', '字字字']);
  for (let i = 1; i < texts.length; i += 1) {
    assert.notEqual(texts[i].codePointAt(0), 'ぁ'.codePointAt(0), 'line must not start with ぁ');
    assert.notEqual(texts[i].codePointAt(0), '。'.codePointAt(0), 'line must not start with 。');
  }
  assertCharsPreserved(r, source, 'kinsoku chain');
});

test('M1427 collapsible space before a non-starter cannot strand it at line start', () => {
  const source = '汉汉汉汉 ー汉汉';
  const r = layout(source, 80);
  const texts = lineTexts(r);
  for (let i = 1; i < texts.length; i += 1) {
    assert.notEqual(texts[i].codePointAt(0), 'ー'.codePointAt(0),
      `no line starts with ー: ${JSON.stringify(texts)}`);
  }
  // Only the boundary collapsible space may be trimmed; all other chars in order.
  assert.equal(texts.join('').replace(/ /g, ''), source.replace(/ /g, ''),
    'non-space characters preserved in order');
});
