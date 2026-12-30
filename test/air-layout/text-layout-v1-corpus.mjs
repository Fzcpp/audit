// M389 TEXT-1: JS oracle corpus + FAF1 font fixture builder for the layout
// kernel `text-layout-v1` slice (grapheme clusters, kinsoku prohibit tables,
// sequence-level break opportunities, letter-spacing / word-spacing /
// tabular-nums run measurement).
//
// One source of truth: the committed FAF1 fixture and JSON corpus are derived
// from `src/air-font/text-layout.mjs` + `src/air-font/grapheme-break.mjs`, so
// the Rust kernel tests and the JS contract tests cannot drift from the oracle.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  layoutText,
  breakOpportunities,
  buildLineBreakProhibitIntervals,
} from '../../src/air-font/text-layout.mjs';
import { graphemeClusterBoundaries } from '../../src/air-font/grapheme-break.mjs';
import {
  encodeFontAsset,
  decodeFontAsset,
  advanceForCodePoint,
  kernForPair,
} from '../../src/air-font/font-asset.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
export const TEXT_LAYOUT_V1_FIXTURE_DIR = path.join(
  AUDIT_DIR,
  'crates',
  'audit-layout-kernel',
  'tests',
  'fixtures',
);
export const TEXT_LAYOUT_V1_FONT_PATH = path.join(TEXT_LAYOUT_V1_FIXTURE_DIR, 'text_layout_v1_font.faf1');
export const TEXT_LAYOUT_V1_CORPUS_PATH = path.join(
  TEXT_LAYOUT_V1_FIXTURE_DIR,
  'text_layout_v1_parity_corpus.json',
);

export const FONT_SIZE_PX = 16;
export const LINE_HEIGHT_PX = 17;

// typed StyleRecord v2 word 80 `WHITE_SPACE` enum (crates/audit-layout-kernel/src/style.rs
// TYPED_STYLE_WHITE_SPACE_KEYWORDS, mirrored by src/air-contracts/style-record-v2.mjs
// `whiteSpace`): index = code, 0 is the unset sentinel. The `text-layout-v1` ABI
// `V2AbiTextLayoutOptions.white_space` uses these exact codes (0 unset -> Normal,
// 6 break-spaces -> PreWrap in the kernel text bridge).
export const WHITE_SPACE_STYLE_CODES = Object.freeze({
  normal: 1,
  nowrap: 2,
  pre: 3,
  'pre-wrap': 4,
  'pre-line': 5,
  'break-spaces': 6,
});

// Digits carry deliberately uneven advances (max 9.5) so `tabular-nums`
// equalization is observable (all 0..9 become 9.5).
const DIGIT_ADVANCES = Object.freeze([9, 7, 8, 9.5, 8, 9, 9, 8.5, 9, 9]);

export function buildFontAssetSpec() {
  const codePoints = [];
  const advances = [];
  const add = (cp, advance) => {
    codePoints.push(cp);
    advances.push(advance);
  };
  add(0x20, 4); // space
  for (let digit = 0; digit < 10; digit += 1) add(0x30 + digit, DIGIT_ADVANCES[digit]);
  for (let cp = 0x21; cp <= 0x7e; cp += 1) {
    if (cp >= 0x30 && cp <= 0x39) continue;
    if (cp >= 0x41 && cp <= 0x5a) {
      add(cp, 10); // uppercase
      continue;
    }
    if (cp >= 0x61 && cp <= 0x7a) {
      add(cp, 8); // lowercase
      continue;
    }
    add(cp, 6); // ASCII punctuation
  }
  // Full-width CJK ideographs, kana and punctuation (16 px each).
  for (const cp of [
    0x3000, 0x3001, 0x3002, 0x300c, 0x300d, 0x300e, 0x300f,
    0x3042, 0x3044, 0x3041, 0x4e2d, 0x4f60, 0x597d, 0x5b57,
    0x6587, 0x65e5, 0x672c, 0x6f22,
    0xff01, 0xff05, 0xff08, 0xff09, 0xff0c, 0xff1a, 0xff1b, 0xff1f,
  ]) {
    add(cp, 16);
  }
  // Word separators / zero-width / break-class / cluster code points.
  add(0x00a0, 4); // NBSP (GL, word separator)
  add(0x00ad, 0); // soft hyphen (BA, hidden zero-width)
  add(0x0301, 0); // combining acute (Extend)
  add(0x200b, 0); // ZWSP
  add(0x200d, 0); // ZWJ
  add(0x2060, 0); // WJ
  add(0xfeff, 0); // BOM (WJ)
  add(0x2010, 6); // HYPHEN (BA)
  add(0x2011, 6); // NON-BREAKING HYPHEN (GL)
  add(0x2013, 8); // EN DASH (BA)
  add(0x2014, 16); // EM DASH (B2)
  add(0x2026, 12); // HORIZONTAL ELLIPSIS (prohibit start)
  add(0x1f600, 16); // grinning face emoji
  add(0x1f1e8, 16); // REGIONAL INDICATOR C
  add(0x1f1f3, 16); // REGIONAL INDICATOR N
  add(0xfe0f, 0); // VARIATION SELECTOR-16
  add(0x1100, 16); // Hangul choseong
  add(0x1161, 16); // Hangul jungseong
  add(0x11a8, 16); // Hangul jongseong
  add(0x1806, 8); // MONGOLIAN TODO SOFT HYPHEN (BB)
  add(0xff66, 8); // half-width katakana WO (CJ break surface)
  add(0xff71, 8); // half-width katakana A
  const kernPairs = [
    [0x41, 0x56, -1.5], // AV
    [0x56, 0x41, -1.5], // VA
    [0x54, 0x6f, -1.0], // To
  ];
  const prohibit = buildLineBreakProhibitIntervals();
  return {
    version: 1,
    unitsPerEm: 1000,
    fontSizePx: FONT_SIZE_PX,
    ascent: 12,
    descent: 4,
    lineGap: 1,
    xHeight: 7,
    faceIndex: 0,
    fontHash: 0x38900001,
    codePoints,
    advances,
    kernPairs,
    coverageIntervals: [],
    prohibitStartIntervals: prohibit.start,
    prohibitEndIntervals: prohibit.end,
  };
}

export function buildFontBytes() {
  return encodeFontAsset(buildFontAssetSpec());
}

export function makeFixtureProvider(asset) {
  return {
    getAdvance(_face, codePoint) {
      const value = advanceForCodePoint(asset, codePoint);
      if (value === undefined) {
        throw new Error(`text-layout-v1 fixture font missing advance for U+${codePoint.toString(16).toUpperCase()}`);
      }
      return value;
    },
    getKern(_face, left, right) {
      return kernForPair(asset, left, right);
    },
    getMetrics(_face) {
      return { ascent: asset.ascent, descent: asset.descent, lineGap: asset.lineGap };
    },
  };
}

// `graphemeClusterBoundaries` reports UTF-16 code unit offsets; the Rust
// kernel works on scalar indices. Map offsets -> scalar indices.
function toScalarBoundaries(text) {
  const offsets = graphemeClusterBoundaries(text);
  const map = new Map([[0, 0]]);
  let scalar = 0;
  let offset = 0;
  for (const ch of text) {
    offset += ch.length;
    scalar += 1;
    map.set(offset, scalar);
  }
  return offsets.map((value) => {
    const mapped = map.get(value);
    if (mapped === undefined) throw new Error(`unmapped UTF-16 boundary ${value}`);
    return mapped;
  });
}

export const GRAPHEME_TEXTS = Object.freeze([
  'abc',
  'a\u0301b',
  'e\u0301\u0327x',
  '中文日本',
  '👨‍👩‍👧x',
  '🇨🇳🇨🇳',
  '🇨🇳🇨🇳🇨',
  '\r\na',
  '\u1100\u1161\u11a8\uac00',
  'a\u200bb',
  '\u263a\ufe0fx',
  'a\u00adb',
]);

export const BREAK_CASES = Object.freeze([
  { name: 'cjk_chars', text: '中文日本', whiteSpace: 'normal' },
  { name: 'latin_words', text: 'hello world', whiteSpace: 'normal' },
  { name: 'space_runs', text: 'a b c', whiteSpace: 'normal' },
  { name: 'collapsed_spaces', text: 'a  b', whiteSpace: 'normal' },
  { name: 'cjk_prohibit_start', text: '中。文', whiteSpace: 'normal' },
  { name: 'cjk_closing_punct_then_latin', text: '你好，abc', whiteSpace: 'normal' },
  { name: 'open_bracket_line_start', text: '（中文）', whiteSpace: 'normal' },
  { name: 'corner_brackets', text: '「中文」', whiteSpace: 'normal' },
  { name: 'word_joiner', text: '中\u2060文', whiteSpace: 'normal' },
  { name: 'bom_word_joiner', text: '中\ufeff文', whiteSpace: 'normal' },
  { name: 'em_dash_b2', text: '中\u2014文', whiteSpace: 'normal' },
  { name: 'em_dash_word', text: 'word\u2014word', whiteSpace: 'normal' },
  { name: 'double_em_dash_b2', text: 'a\u2014\u2014b', whiteSpace: 'normal' },
  { name: 'em_dash_spaced_b2', text: 'a \u2014 b', whiteSpace: 'normal' },
  { name: 'hyphen_ba', text: 'a-b', whiteSpace: 'normal' },
  { name: 'hyphen_before_digit', text: 'a-5', whiteSpace: 'normal' },
  { name: 'date_hyphens', text: '2024-01-15', whiteSpace: 'normal' },
  { name: 'url_double_slash', text: 'http://x', whiteSpace: 'normal' },
  { name: 'leading_double_slash', text: '//x', whiteSpace: 'normal' },
  { name: 'single_slash', text: 'a/b', whiteSpace: 'normal' },
  { name: 'zwsp_lb7_lb8', text: 'a\u200bb', whiteSpace: 'normal' },
  { name: 'nbsp_gl', text: 'a\u00a0b', whiteSpace: 'normal' },
  { name: 'soft_hyphen_ba', text: 'a\u00adb', whiteSpace: 'normal' },
  { name: 'percent_prohibit_start', text: '1%a', whiteSpace: 'normal' },
  { name: 'mixed_cjk_latin_spaces', text: '中文 abc 中文', whiteSpace: 'normal' },
  { name: 'ns_nonstarter', text: 'あ\u3001い', whiteSpace: 'normal' },
  { name: 'combining_cluster_no_break', text: 'A\u0301B', whiteSpace: 'normal' },
  { name: 'collapsible_vt', text: 'a\u000bb', whiteSpace: 'normal' },
  { name: 'cjk_latin_mix', text: '中a文', whiteSpace: 'normal' },
  { name: 'emoji_sequence', text: '😀😀', whiteSpace: 'normal' },
  { name: 'emoji_zwj_cluster', text: '👨‍👩‍👧x', whiteSpace: 'normal' },
  { name: 'hyphen_u2010', text: 'a\u2010b', whiteSpace: 'normal' },
  { name: 'non_breaking_hyphen_gl', text: 'a\u2011b', whiteSpace: 'normal' },
  { name: 'mongolian_bb', text: 'a\u1806b', whiteSpace: 'normal' },
  { name: 'open_bracket_combining', text: '（\u0301中', whiteSpace: 'normal' },
  { name: 'ideographic_space', text: '中\u3000文', whiteSpace: 'normal' },
  { name: 'vertical_bar_ba', text: 'a|b', whiteSpace: 'normal' },
  { name: 'small_kana_ns', text: 'あぁい', whiteSpace: 'normal' },
  { name: 'ellipsis_prohibit_start', text: '中\u2026文', whiteSpace: 'normal' },
  { name: 'percent_done', text: '100%done', whiteSpace: 'normal' },
  { name: 'colon_time', text: '12:30', whiteSpace: 'normal' },
  { name: 'curly_apostrophe', text: 'don\u2019t', whiteSpace: 'normal' },
  { name: 'pre_wrap_spaces', text: 'a  b', whiteSpace: 'pre-wrap' },
  { name: 'pre_wrap_tab', text: 'a\tb', whiteSpace: 'pre-wrap' },
  { name: 'pre_wrap_hard_break', text: 'a\nb', whiteSpace: 'pre-wrap' },
  { name: 'pre_wrap_space_then_prohibit_start', text: '中  。', whiteSpace: 'pre-wrap' },
  { name: 'pre_wrap_single_space', text: 'a b', whiteSpace: 'pre-wrap' },
  { name: 'pre_wrap_open_bracket_spaces', text: '（ 中', whiteSpace: 'pre-wrap' },
  { name: 'pre_wrap_ideographic_space', text: '中\u3000文', whiteSpace: 'pre-wrap' },
]);

export const MEASURE_CASES = Object.freeze([
  { name: 'plain_av_kern', text: 'AV', whiteSpace: 'normal', letterSpacing: 0, wordSpacing: 0, tabularNumeric: false },
  { name: 'kern_and_letters', text: 'AVATo', whiteSpace: 'normal', letterSpacing: 0, wordSpacing: 0, tabularNumeric: false },
  { name: 'letter_spacing_scalar', text: 'ab', whiteSpace: 'normal', letterSpacing: 2, wordSpacing: 0, tabularNumeric: false },
  { name: 'letter_spacing_clusters', text: 'A\u0301B', whiteSpace: 'normal', letterSpacing: 2, wordSpacing: 0, tabularNumeric: false },
  { name: 'word_spacing_letters', text: 'a b', whiteSpace: 'normal', letterSpacing: 1, wordSpacing: 4, tabularNumeric: false },
  { name: 'tabular_nums', text: '1234 0 31', whiteSpace: 'normal', letterSpacing: 0, wordSpacing: 0, tabularNumeric: true },
  { name: 'tabular_nums_spacing', text: '1234 0 31', whiteSpace: 'normal', letterSpacing: 1.5, wordSpacing: 2, tabularNumeric: true },
  { name: 'zero_width_hidden', text: 'a\u200bb', whiteSpace: 'normal', letterSpacing: 1, wordSpacing: 0, tabularNumeric: false },
  { name: 'nbsp_word_spacing', text: 'a\u00a0b', whiteSpace: 'normal', letterSpacing: 0, wordSpacing: 3, tabularNumeric: false },
  { name: 'cjk_letter_spacing', text: '中文', whiteSpace: 'normal', letterSpacing: 2, wordSpacing: 0, tabularNumeric: false },
  { name: 'pre_preserve_spaces', text: 'a  b', whiteSpace: 'pre', letterSpacing: 1, wordSpacing: 0, tabularNumeric: false },
  { name: 'pre_wrap_tab_at_line_start', text: '\tab', whiteSpace: 'pre-wrap', letterSpacing: 1, wordSpacing: 0, tabularNumeric: false },
  { name: 'pre_wrap_cjk_space', text: '中 文', whiteSpace: 'pre-wrap', letterSpacing: 0.5, wordSpacing: 0, tabularNumeric: false },
  { name: 'soft_hyphen_hidden', text: 'a\u00adb', whiteSpace: 'pre', letterSpacing: 1, wordSpacing: 0, tabularNumeric: false },
  { name: 'hidden_and_cluster', text: 'a\u0301\u200bb', whiteSpace: 'normal', letterSpacing: 1, wordSpacing: 0, tabularNumeric: false },
]);

function buildMeasureCase(spec, provider, asset) {
  const font = {
    family: 'TextLayoutV1Fixture',
    sizePx: FONT_SIZE_PX,
    weight: 400,
    style: 'normal',
  };
  if (spec.tabularNumeric) font.fontVariantNumeric = 'tabular-nums';
  const result = layoutText({
    text: spec.text,
    font,
    lineHeightPx: LINE_HEIGHT_PX,
    letterSpacing: spec.letterSpacing,
    wordSpacing: spec.wordSpacing,
    whiteSpace: spec.whiteSpace,
    textAlign: 'left',
    textTransform: 'none',
    metricsProvider: provider,
  });
  const glyphs = [];
  for (const line of result.lines) {
    for (const glyph of line.glyphs) glyphs.push(glyph);
  }
  return {
    name: spec.name,
    input: {
      text: spec.text,
      whiteSpace: spec.whiteSpace,
      letterSpacing: spec.letterSpacing,
      wordSpacing: spec.wordSpacing,
      tabularNumeric: spec.tabularNumeric,
    },
    expected: {
      text: glyphs.map((glyph) => glyph.char).join(''),
      advances: glyphs.map((glyph) => glyph.advancePx),
      ascent: result.ascentPx,
      descent: result.descentPx,
      normalLineHeight: asset.ascent + asset.descent + asset.lineGap,
      lineAscent: result.lines[0].baselineY,
      lineBoxHeight: result.lineHeightPx,
    },
  };
}

export function buildCorpus(fontBytes = buildFontBytes()) {
  const asset = decodeFontAsset(new Uint8Array(fontBytes));
  const provider = makeFixtureProvider(asset);
  const prohibit = buildLineBreakProhibitIntervals();
  return {
    format: 'text-layout-v1-parity/1',
    fontFixture: 'text_layout_v1_font.faf1',
    fontSizePx: FONT_SIZE_PX,
    lineHeightPx: LINE_HEIGHT_PX,
    whiteSpaceCodes: { ...WHITE_SPACE_STYLE_CODES },
    kinsoku: {
      start: prohibit.start.map((iv) => [iv.start, iv.end]),
      end: prohibit.end.map((iv) => [iv.start, iv.end]),
    },
    graphemeCases: GRAPHEME_TEXTS.map((text) => ({
      text,
      boundaries: toScalarBoundaries(text),
    })),
    breakCases: BREAK_CASES.map((spec) => {
      const result = breakOpportunities(spec.text, { whiteSpace: spec.whiteSpace });
      return {
        name: spec.name,
        text: spec.text,
        whiteSpace: spec.whiteSpace,
        normalizedText: result.text,
        preserveSpaces: result.preserveSpaces,
        opportunities: result.opportunities,
      };
    }),
    measureCases: MEASURE_CASES.map((spec) => buildMeasureCase(spec, provider, asset)),
  };
}

export function readCommittedFontBytes() {
  return new Uint8Array(readFileSync(TEXT_LAYOUT_V1_FONT_PATH));
}

export function readCommittedCorpus() {
  return JSON.parse(readFileSync(TEXT_LAYOUT_V1_CORPUS_PATH, 'utf8'));
}
