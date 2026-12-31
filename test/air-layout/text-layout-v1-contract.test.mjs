// M389 TEXT-1: layout kernel `text-layout-v1` slice contract (runs against the
// default feature-off checkout, no Rust toolchain required):
//   - Cargo.toml declares `text-layout-v1 = ["abi-v2"]` default-off;
//   - the committed unified core (`crates/audit-core/dist-v5`) links the 5
//     additive `air_layout_text_*` slice exports with 0 imports (M131 retired
//     the standalone layout dist);
//   - `src/text_layout.rs` gates every export behind
//     `#[cfg(feature = "text-layout-v1")]`; `v2_abi.rs` keeps 51 unique
//     `air_layout_*` functions and `core_embed.rs` keeps the 34/40/44 cfg split;
//   - the committed FAF1 fixture + parity corpus JSON equal a fresh JS-oracle
//     computation (`buildCorpus` / `buildFontBytes`), so the Rust parity tests
//     and the JS oracle cannot drift;
//   - the JS oracle keeps `layoutText` intact and exposes the additive
//     `breakOpportunities` parity helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUDIT_DIR,
  TEXT_LAYOUT_V1_CORPUS_PATH,
  TEXT_LAYOUT_V1_FONT_PATH,
  buildCorpus,
  buildFontBytes,
  readCommittedCorpus,
  readCommittedFontBytes,
} from './text-layout-v1-corpus.mjs';
import {
  LINE_BREAK_PROHIBIT_END,
  LINE_BREAK_PROHIBIT_START,
  breakOpportunities,
  buildLineBreakProhibitIntervals,
  isProhibitLineEnd,
  isProhibitLineStart,
  layoutText,
} from '../../src/air-font/text-layout.mjs';
import { graphemeClusterBoundaries } from '../../src/air-font/grapheme-break.mjs';
import { decodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { STYLE_V2_ENUM } from '../../src/air-contracts/style-record-v2.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const CRATE_DIR = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel');
const DIST_WASM = path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm');

const TEXT_LAYOUT_EXPORTS = Object.freeze([
  'air_layout_text_abi_version',
  'air_layout_text_break_opportunities',
  'air_layout_text_cluster_boundaries',
  'air_layout_text_kinsoku_intervals',
  'air_layout_text_measure',
]);

function readCrateFile(rel) {
  return readFileSync(path.join(CRATE_DIR, rel), 'utf8').replace(/\r\n?/g, '\n');
}

test('M389 text-layout-v1 Cargo feature is default-off, implies abi-v2; unified core links the 5 text exports', () => {
  const cargoToml = readCrateFile('Cargo.toml');
  assert.match(cargoToml, /^default = \[\]$/m);
  assert.match(cargoToml, /^abi-v2 = \[\]$/m);
  assert.match(cargoToml, /^abi-v3 = \["abi-v2"\]$/m);
  assert.match(cargoToml, /^text-layout-v1 = \["abi-v2"\]$/m);

  const module = new WebAssembly.Module(readFileSync(DIST_WASM));
  const names = WebAssembly.Module.exports(module).map((entry) => entry.name);
  const airLayout = names.filter((name) => name.startsWith('air_layout_'));
  assert.equal(WebAssembly.Module.imports(module).length, 0, 'zero wasm imports');
  assert.ok(airLayout.length >= 34, 'unified core carries the base air_layout_* surface');
  for (const name of TEXT_LAYOUT_EXPORTS) {
    assert.equal(airLayout.includes(name), true, `${name} must be linked into the unified core`);
  }
});

test('M389 src/text_layout.rs gates the 5 additive exports behind text-layout-v1', () => {
  const textLayout = readCrateFile('src/text_layout.rs');
  for (const name of TEXT_LAYOUT_EXPORTS) {
    const pattern = new RegExp(
      `#\\[cfg\\(feature = "text-layout-v1"\\)\\]\\n\\s*#\\[no_mangle\\]\\n(?:\\s*#\\[[^\\n]*\\]\\n)*\\s*pub extern "C" fn ${name}\\b`,
    );
    assert.match(textLayout, pattern, `${name} must be a cfg(feature = "text-layout-v1") export`);
  }
  assert.match(textLayout, /pub const TEXT_LAYOUT_ABI_VERSION: u32 = 1;/);
  assert.match(textLayout, /pub const V2_ABI_TEXT_LAYOUT_OPT_APPLY_KERNING: u32 = 1 << 0;/);
  assert.match(textLayout, /pub const V2_ABI_TEXT_LAYOUT_OPT_CLUSTER_LETTER_SPACING: u32 = 1 << 1;/);
  assert.match(textLayout, /pub const V2_ABI_TEXT_LAYOUT_OPT_TABULAR_NUMERIC: u32 = 1 << 2;/);
  assert.match(textLayout, /assert!\(std::mem::size_of::<V2AbiTextLayoutOptions>\(\) == 32\);/);
  // white_space option uses typed StyleRecord v2 word 80 codes (0 unset -> Normal,
  // 1 normal / 2 nowrap / 3 pre / 4 pre-wrap / 5 pre-line / 6 break-spaces -> PreWrap).
  assert.match(textLayout, /0 \| 1 => Some\(WhiteSpaceMode::Normal\),/);
  assert.match(textLayout, /2 => Some\(WhiteSpaceMode::Nowrap\),/);
  assert.match(textLayout, /3 => Some\(WhiteSpaceMode::Pre\),/);
  assert.match(textLayout, /4 => Some\(WhiteSpaceMode::PreWrap\),/);
  assert.match(textLayout, /5 => Some\(WhiteSpaceMode::PreLine\),/);
  assert.match(textLayout, /6 => Some\(WhiteSpaceMode::PreWrap\),/);
  assert.match(textLayout, /if options\.tab_size == 0 \{/);
  assert.match(textLayout, /assert!\(std::mem::size_of::<V2AbiTextLayoutMetrics>\(\) == 32\);/);
  // The line-break slice reuses the shared kernel helpers (no duplicate tables).
  assert.match(textLayout, /use crate::layout::font_run_bridge::\{/);
  assert.match(textLayout, /use crate::layout::grapheme::cluster_boundaries as grapheme_cluster_boundaries;/);

  // v2_abi.rs keeps 51 unique air_layout_* functions (34 base + 6 abi-v2 + 4 abi-v3
  // + 5 text-layout-v1 + 2 hooks-v1 + 1 math-expr-v1; sticky-v1 reuses the shared
  // sticky exports); core_embed keeps the 34 / 40 / 44 cfg split (plus the
  // additive sticky-v1 / hooks-v1 arms) through its `define_exports!` table.
  const v2Abi = readCrateFile('src/v2_abi.rs');
  const unique = new Set(
    [...v2Abi.matchAll(/pub extern "C" fn (air_layout_[a-z0-9_]+)/g)].map((m) => m[1]),
  );
  assert.equal(unique.size, 51, 'v2_abi.rs stays at 51 air_layout_* functions');
  const coreEmbed = readCrateFile('src/core_embed.rs');
  assert.match(
    coreEmbed,
    /#\[cfg\(all\(not\(feature = "abi-v2"\), not\(feature = "sticky-v1"\), not\(feature = "hooks-v1"\)\)\)\]\n\/\/ default\ndefine_exports!\(34, \[/,
  );
  assert.match(
    coreEmbed,
    /#\[cfg\(all\(feature = "abi-v2", not\(feature = "abi-v3"\), not\(feature = "text-layout-v1"\), not\(feature = "sticky-v1"\), not\(feature = "hooks-v1"\)\)\)\]\n\/\/ abi-v2\ndefine_exports!\(40, \[/,
  );
  assert.match(
    coreEmbed,
    /#\[cfg\(all\(feature = "abi-v2", feature = "abi-v3", not\(feature = "text-layout-v1"\), not\(feature = "sticky-v1"\), not\(feature = "hooks-v1"\)\)\)\]\n\/\/ abi-v3\ndefine_exports!\(44, \[/,
  );
});

test('M389 committed FAF1 fixture + parity corpus equal a fresh JS-oracle computation', () => {
  const committedFont = readCommittedFontBytes();
  const freshFont = buildFontBytes();
  assert.deepEqual(
    Buffer.from(committedFont).toString('hex'),
    Buffer.from(freshFont).toString('hex'),
    'committed text_layout_v1_font.faf1 must match the JS oracle encoding',
  );
  const asset = decodeFontAsset(committedFont);
  assert.equal(asset.fontSizePx, 16);
  assert.equal(asset.ascent, 12);
  assert.equal(asset.descent, 4);
  assert.equal(asset.lineGap, 1);
  assert.equal(asset.xHeight, 7);
  assert.ok(asset.codePoints.includes(0x4e2d), 'CJK 中 present');
  assert.ok(asset.codePoints.includes(0x1f600), 'emoji present');
  // Kern pairs are stored sorted by (left, right).
  assert.deepEqual(asset.kernPairs, [
    { left: 0x41, right: 0x56, value: -1.5 },
    { left: 0x54, right: 0x6f, value: -1 },
    { left: 0x56, right: 0x41, value: -1.5 },
  ]);

  const committed = readCommittedCorpus();
  const fresh = buildCorpus(freshFont);
  assert.deepEqual(committed, fresh, 'committed parity corpus must match fresh JS oracle output');
  assert.equal(committed.format, 'text-layout-v1-parity/1');
  assert.equal(committed.fontFixture, 'text_layout_v1_font.faf1');
  // typed StyleRecord v2 word 80 WHITE_SPACE enum (0 = unset sentinel -> Normal):
  // the text-layout-v1 ABI white_space option uses these exact codes.
  assert.deepEqual(committed.whiteSpaceCodes, {
    normal: 1,
    nowrap: 2,
    pre: 3,
    'pre-wrap': 4,
    'pre-line': 5,
    'break-spaces': 6,
  });
  assert.deepEqual(committed.whiteSpaceCodes, { ...STYLE_V2_ENUM.whiteSpace });
  assert.ok(committed.graphemeCases.length >= 12);
  assert.ok(committed.breakCases.length >= 40);
  assert.ok(committed.measureCases.length >= 12);

  // Kinsoku intervals come from the single canonical JS strings.
  const js = buildLineBreakProhibitIntervals();
  assert.deepEqual(
    committed.kinsoku.start,
    js.start.map((iv) => [iv.start, iv.end]),
  );
  assert.deepEqual(
    committed.kinsoku.end,
    js.end.map((iv) => [iv.start, iv.end]),
  );
  assert.equal(Array.from(LINE_BREAK_PROHIBIT_START).length, 66);
  assert.equal(Array.from(LINE_BREAK_PROHIBIT_END).length, 19);
  // Spot-check: the baked intervals agree with the JS predicates.
  for (const [start, end] of committed.kinsoku.start) {
    assert.equal(isProhibitLineStart(start), true, `U+${start.toString(16)} prohibit-start`);
    assert.equal(isProhibitLineStart(end), true, `U+${end.toString(16)} prohibit-start`);
  }
  for (const [start] of committed.kinsoku.end) {
    assert.equal(isProhibitLineEnd(start), true, `U+${start.toString(16)} prohibit-end`);
  }

  // Grapheme cases are scalar-indexed and agree with the JS cluster tracker.
  for (const entry of committed.graphemeCases) {
    assert.equal(entry.boundaries[0], 0, `grapheme ${entry.text}: starts at 0`);
    assert.equal(
      entry.boundaries[entry.boundaries.length - 1],
      Array.from(entry.text).length,
      `grapheme ${entry.text}: ends at scalar count`,
    );
    assert.deepEqual(entry.boundaries, [...entry.boundaries].sort((a, b) => a - b));
  }
  assert.deepEqual(committed.graphemeCases[0], { text: 'abc', boundaries: [0, 1, 2, 3] });
  // The JS tracker reports UTF-16 offsets: the ZWJ family is one cluster (0 -> 8)
  // followed by the ASCII scalar (8 -> 9).
  assert.deepEqual(graphemeClusterBoundaries('👨‍👩‍👧x'), [0, 8, 9]);
  assert.deepEqual(
    committed.graphemeCases.find((entry) => entry.text === '👨‍👩‍👧x').boundaries,
    [0, 5, 6],
  );

  // Break cases: normalizedText + preserveSpaces + opportunities mirror the oracle.
  for (const entry of committed.breakCases) {
    const freshBreak = breakOpportunities(entry.text, { whiteSpace: entry.whiteSpace });
    assert.equal(entry.normalizedText, freshBreak.text, `break ${entry.name}: normalizedText`);
    assert.equal(entry.preserveSpaces, freshBreak.preserveSpaces, `break ${entry.name}: preserveSpaces`);
    assert.deepEqual(entry.opportunities, freshBreak.opportunities, `break ${entry.name}: opportunities`);
  }
  const byName = new Map(committed.breakCases.map((entry) => [entry.name, entry]));
  assert.deepEqual(byName.get('cjk_chars').opportunities, [1, 2, 3]);
  assert.deepEqual(byName.get('word_joiner').opportunities, []);
  assert.deepEqual(byName.get('nbsp_gl').opportunities, []);
  assert.deepEqual(byName.get('em_dash_word').opportunities, [4, 5]);
  assert.deepEqual(byName.get('url_double_slash').opportunities, []);
  assert.deepEqual(byName.get('zwsp_lb7_lb8').opportunities, [2]);
  assert.deepEqual(byName.get('emoji_zwj_cluster').opportunities, [5]);

  // Measure cases: expected advances/metrics come from layoutText itself.
  for (const entry of committed.measureCases) {
    const input = entry.input;
    const expected = entry.expected;
    assert.equal(Array.from(expected.text).length, expected.advances.length, `measure ${entry.name}: scalar/advance count`);
    assert.equal(expected.normalLineHeight, 17, `measure ${entry.name}: natural line height`);
    assert.equal(expected.lineBoxHeight, 17, `measure ${entry.name}: line box height`);
    assert.equal(expected.lineAscent, 12.5, `measure ${entry.name}: line ascent`);
    assert.ok(expected.advances.every((value) => Number.isFinite(value) && value >= 0));
    // Recompute with layoutText for a direct oracle check on one representative case.
    if (entry.name === 'tabular_nums') {
      const font = { family: 'TextLayoutV1Fixture', sizePx: 16, weight: 400, style: 'normal', fontVariantNumeric: 'tabular-nums' };
      const provider = {
        getAdvance: (_f, cp) => asset.advances[asset.codePoints.indexOf(cp)],
        getKern: () => 0,
        getMetrics: () => ({ ascent: asset.ascent, descent: asset.descent, lineGap: asset.lineGap }),
      };
      const res = layoutText({
        text: input.text,
        font,
        lineHeightPx: 17,
        letterSpacing: input.letterSpacing,
        wordSpacing: input.wordSpacing,
        whiteSpace: input.whiteSpace,
        textTransform: 'none',
        metricsProvider: provider,
      });
      assert.deepEqual(
        res.lines.flatMap((line) => line.glyphs.map((glyph) => glyph.advancePx)),
        expected.advances,
      );
    }
  }
});

test('M389 JS oracle keeps layoutText intact and exposes additive breakOpportunities', () => {
  const source = readFileSync(path.join(AUDIT_DIR, 'src', 'air-font', 'text-layout.mjs'), 'utf8');
  assert.match(source, /export function layoutText\(options = \{\}\) \{/);
  assert.match(source, /export function breakOpportunities\(text, options = \{\}\) \{/);
  // breakOpportunities is purely structural: no metricsProvider required and
  // wrapping modes still report structural opportunities.
  const pre = breakOpportunities('a  b', { whiteSpace: 'pre-wrap' });
  assert.equal(pre.preserveSpaces, true);
  assert.deepEqual(pre.opportunities, [2, 3]);
  const nowrap = breakOpportunities('中文日本', { whiteSpace: 'nowrap' });
  assert.equal(nowrap.preserveSpaces, false);
  assert.deepEqual(nowrap.opportunities, [1, 2, 3]);
  const empty = breakOpportunities('', {});
  assert.deepEqual(empty.opportunities, []);
  assert.equal(empty.text, '');
  // layoutText still wraps using the same structural opportunities: at a narrow
  // width "中。文" breaks only after the full "中。" cluster pair.
  const font = { family: 'F', sizePx: 16, weight: 400, style: 'normal' };
  const provider = {
    getAdvance: () => 16,
    getKern: () => 0,
    getMetrics: () => ({ ascent: 12, descent: 4, lineGap: 1 }),
  };
  const wrapped = layoutText({
    text: '中。文',
    font,
    lineHeightPx: 17,
    whiteSpace: 'normal',
    maxWidth: 0.001,
    metricsProvider: provider,
  });
  assert.deepEqual(wrapped.lines.map((line) => line.text), ['中。', '文']);
});
