// M205: JS layoutText parity corpus builder for the layout kernel abi-v2
// text outputs. The corpus is generated from the committed v1 FAF1 fixture
// and `layoutText` so both the JS test (fixture freshness) and the Rust
// `--features abi-v2` integration test (kernel glyph rows / advances /
// baseline / text_out) compare against one source of truth.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { layoutText, applyTextTransform } from '../../src/air-font/text-layout.mjs';
import {
  decodeFontAsset,
  advanceForCodePoint,
  kernForPair,
} from '../../src/air-font/font-asset.mjs';
import {
  createGraphemeTracker,
  isZeroWidthFormatGlyph,
} from '../../src/air-font/grapheme-break.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
export const FIXTURE_DIR = path.join(
  AUDIT_DIR,
  'crates',
  'audit-layout-kernel',
  'tests',
  'fixtures',
);
export const PARITY_FONT_PATH = path.join(FIXTURE_DIR, 'font_asset_text_pipeline.faf1');
export const PARITY_CORPUS_PATH = path.join(FIXTURE_DIR, 'text_layout_parity_corpus.json');
export const FONT_SIZE_PX = 16;
export const LINE_HEIGHT_PX = 17;

export function makeFixtureProvider(asset) {
  return {
    getAdvance(_face, codePoint) {
      const value = advanceForCodePoint(asset, codePoint);
      if (value === undefined) {
        throw new Error(`fixture font missing advance for U+${codePoint.toString(16).toUpperCase()}`);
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

export const PARITY_CASES = Object.freeze([
  {
    name: 'plain_av_kern',
    text: 'AV',
    whiteSpace: 'normal',
    letterSpacing: 0,
    wordSpacing: 0,
    textTransform: 'none',
    tabularNumeric: false,
  },
  {
    name: 'letter_and_word_spacing',
    text: 'a b',
    whiteSpace: 'normal',
    letterSpacing: 2,
    wordSpacing: 4,
    textTransform: 'none',
    tabularNumeric: false,
  },
  {
    name: 'normal_space_collapse',
    text: 'a   b\tc',
    whiteSpace: 'normal',
    letterSpacing: 0,
    wordSpacing: 0,
    textTransform: 'none',
    tabularNumeric: false,
  },
  {
    name: 'pre_preserve_spaces',
    text: 'a  b',
    whiteSpace: 'pre',
    letterSpacing: 0,
    wordSpacing: 0,
    textTransform: 'none',
    tabularNumeric: false,
  },
  {
    name: 'uppercase_transform',
    text: 'ab cd',
    whiteSpace: 'normal',
    letterSpacing: 0,
    wordSpacing: 3,
    textTransform: 'uppercase',
    tabularNumeric: false,
  },
  {
    name: 'lowercase_transform_kern',
    text: 'AB CV',
    whiteSpace: 'normal',
    letterSpacing: 1,
    wordSpacing: 0,
    textTransform: 'lowercase',
    tabularNumeric: false,
  },
  {
    name: 'capitalize_transform',
    text: 'ab cd-ef',
    whiteSpace: 'normal',
    letterSpacing: 0,
    wordSpacing: 0,
    textTransform: 'capitalize',
    tabularNumeric: false,
  },
  {
    name: 'tabular_nums_digits',
    text: '1234 0 31',
    whiteSpace: 'normal',
    letterSpacing: 0,
    wordSpacing: 0,
    textTransform: 'none',
    tabularNumeric: true,
  },
  {
    name: 'combining_cluster_letter_spacing',
    text: 'A\u0301B',
    whiteSpace: 'normal',
    letterSpacing: 2,
    wordSpacing: 0,
    textTransform: 'none',
    tabularNumeric: false,
  },
  {
    name: 'zero_width_format_hidden',
    text: 'a\u200bb',
    whiteSpace: 'normal',
    letterSpacing: 1,
    wordSpacing: 0,
    textTransform: 'none',
    tabularNumeric: false,
  },
  {
    name: 'soft_hyphen_hidden',
    text: 'a\u00adb',
    whiteSpace: 'pre',
    letterSpacing: 1,
    wordSpacing: 0,
    textTransform: 'none',
    tabularNumeric: false,
  },
  {
    name: 'pre_hard_break_two_lines',
    text: 'a\nb',
    whiteSpace: 'pre',
    letterSpacing: 0,
    wordSpacing: 0,
    textTransform: 'none',
    tabularNumeric: false,
  },
]);

function normalizeExpectedVisualText(rawText, whiteSpace, textTransform) {
  const unified = applyTextTransform(rawText, textTransform).replace(/\r\n?/g, '\n');
  if (whiteSpace === 'pre' || whiteSpace === 'pre-wrap') return unified;
  const folded = unified.replace(/[\u000b\u000c\u0085]+/g, ' ');
  if (whiteSpace === 'pre-line') {
    return folded.split('\n').map((part) => part.replace(/[ \t]+/g, ' ')).join('\n');
  }
  return folded.replace(/[\t\n ]+/g, ' ');
}

function clusterLineGlyphs(line, lineStartScalar) {
  const glyphs = line.glyphs;
  const cps = glyphs.map((glyph) => glyph.codePoint);
  const tracker = createGraphemeTracker();
  const boundaries = [0];
  for (let i = 0; i < cps.length; i += 1) {
    const joined = tracker(cps[i]);
    if (!joined && i > 0) boundaries.push(i);
  }
  boundaries.push(cps.length);
  const clusters = [];
  let scalar = lineStartScalar;
  for (let c = 0; c < boundaries.length - 1; c += 1) {
    const from = boundaries[c];
    const to = boundaries[c + 1];
    let text = '';
    let advance = 0;
    let hidden = true;
    for (let i = from; i < to; i += 1) {
      const glyph = glyphs[i];
      text += glyph.char;
      advance += glyph.advancePx;
      hidden = hidden && isZeroWidthFormatGlyph(glyph.codePoint);
    }
    const first = glyphs[from];
    // layoutText's final glyph rows only expose {codePoint, char, advancePx, x,
    // lineIndex}; the CSS Text 3 flags are pure functions of the scalar:
    // zero-width format glyphs are hidden (ignored), U+0020 is the justify
    // space item, every visible cluster tail carries spacingAfter, and the
    // digit cluster carries the tabular flag when tabular-nums is requested.
    const justifySpace = first.codePoint === 0x20;
    const spacingAfter = !hidden;
    const scalarEnd = scalar + Array.from(text).length;
    clusters.push({
      charStart: scalar,
      charEnd: scalarEnd,
      text,
      codePoint: first.codePoint,
      advancePx: advance,
      x: first.x,
      hidden,
      justifySpace,
      spacingAfter,
    });
    scalar = scalarEnd;
  }
  return clusters;
}

function isHardBreakChar(ch, preserveSpaces) {
  if (ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029') return true;
  if (!preserveSpaces) return false;
  return ch === '\u000b' || ch === '\u000c' || ch === '\u0085';
}

export function buildParityCase(caseSpec, provider) {
  const font = {
    family: 'ParityFixture',
    sizePx: FONT_SIZE_PX,
    weight: 400,
    style: 'normal',
  };
  if (caseSpec.tabularNumeric) font.fontVariantNumeric = 'tabular-nums';
  const result = layoutText({
    text: caseSpec.text,
    font,
    lineHeightPx: LINE_HEIGHT_PX,
    letterSpacing: caseSpec.letterSpacing,
    wordSpacing: caseSpec.wordSpacing,
    whiteSpace: caseSpec.whiteSpace,
    textAlign: 'left',
    textTransform: caseSpec.textTransform,
    metricsProvider: provider,
  });
  const textOut = normalizeExpectedVisualText(
    caseSpec.text,
    caseSpec.whiteSpace,
    caseSpec.textTransform,
  );
  const outScalars = Array.from(textOut);
  const preserveSpaces = caseSpec.whiteSpace === 'pre' || caseSpec.whiteSpace === 'pre-wrap';
  let cursor = 0;
  const lines = result.lines.map((line) => {
    const lineStart = cursor;
    const clusters = clusterLineGlyphs(line, lineStart).map((cluster) => ({
      ...cluster,
      tabular: caseSpec.tabularNumeric
        && cluster.codePoint >= 0x30 && cluster.codePoint <= 0x39,
    }));
    const lineScalarCount = Array.from(line.text).length;
    cursor = lineStart + lineScalarCount;
    if (cursor < outScalars.length && isHardBreakChar(outScalars[cursor], preserveSpaces)) {
      cursor += 1;
    }
    return {
      lineIndex: line.lineIndex,
      text: line.text,
      width: line.width,
      baselineY: line.baselineY,
      x: line.x,
      y: line.y,
      clusters,
    };
  });
  return {
    name: caseSpec.name,
    input: {
      text: caseSpec.text,
      whiteSpace: caseSpec.whiteSpace,
      letterSpacing: caseSpec.letterSpacing,
      wordSpacing: caseSpec.wordSpacing,
      textTransform: caseSpec.textTransform,
      tabularNumeric: caseSpec.tabularNumeric,
    },
    expected: {
      visualText: result.visualText,
      textOut,
      glyphCount: result.glyphCount,
      lines,
    },
  };
}

export function buildParityCorpus() {
  const asset = decodeFontAsset(new Uint8Array(readFileSync(PARITY_FONT_PATH)));
  const provider = makeFixtureProvider(asset);
  return {
    format: 'm205-text-layout-parity/1',
    fontFixture: 'font_asset_text_pipeline.faf1',
    fontSizePx: FONT_SIZE_PX,
    lineHeightPx: LINE_HEIGHT_PX,
    cases: PARITY_CASES.map((caseSpec) => buildParityCase(caseSpec, provider)),
  };
}
