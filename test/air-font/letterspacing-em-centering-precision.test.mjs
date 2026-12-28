// M1292 precision pins for air-font text-layout letter-spacing units and
// center alignment (wave-25 follow-up to M1222/M940).
//
// Contract established by reading the actual input chain:
// - text-layout.mjs `layoutText` resolves `opts.letterSpacing` itself
//   through `parsePxNumber(value, fontSizePx, 0, false, true)`: numbers and
//   bare numeric strings are px (no multiplier heuristic), `px` is px,
//   `em`/`%` resolve against the element's own font size, negatives are
//   kept, and `normal`/empty/invalid degrade to 0.
// - The production callers (air-style resolver slot, layout-options
//   `spacingLengthToPx`, font-engine `measureText`'s `safeNumber`) already
//   fold CSS lengths to px numbers before they reach layoutText, so a bare
//   number here is px by contract — `0.42` at fontSize 100 stays 0.42px and
//   must never be re-read as 0.42em. The only caller that forwards a raw
//   string is font-engine `layoutText` (early string passthrough), which is
//   exactly why the string `em` form must resolve here.
// - Per CSS Text 3 §1.3/§7.2 letter-spacing is added after every extended
//   grapheme cluster, including the last one on a line, so for N clusters
//   the folded width is sum(advances) + N * letterSpacing (plus wordSpacing
//   on word separators). M1222 confirmed with headless-Chrome geometry
//   (M940) that center/right alignment measures this same untrimmed folded
//   width with NO additional ±letterSpacing adjustment; these tests pin the
//   `em` forms and scale precisely (fontSize 100 so 0.42em = 42px steps are
//   exact), single-glyph lines, and trailing-space modes that M1222's
//   16/20px cases did not cover.
//
// Deterministic fake provider: Latin 10px, space 4px, combining acute 0px,
// CJK (> U+2E80) 16px, no kern. All expected values are exact literals.
import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText } from '../../src/air-font/text-layout.mjs';

function makeProvider() {
  return {
    getAdvance(face, cp) {
      if (cp === 0x20) return 4;
      if (cp === 0x0301) return 0;
      if (cp > 0x2e80) return 16;
      return 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
}

function layout(text, options = {}) {
  const { fontSizePx = 16, ...rest } = options;
  return layoutText({
    text,
    font: { sizePx: fontSizePx },
    lineHeightPx: 20,
    metricsProvider: makeProvider(),
    ...rest,
  });
}

function approx(actual, expected, eps = 1e-9, label = '') {
  assert.ok(Math.abs(actual - expected) <= eps, `${label} expected ${expected}, got ${actual}`);
}

// Repo invariants: glyph pens chain by advancePx from line.x and
// line.width is the folded sum of advancePx values.
function assertPenInvariants(r, label) {
  for (const line of r.lines) {
    let pen = line.x;
    for (const g of line.glyphs) {
      assert.equal(g.x, pen, `${label}: glyph pen follows advancePx chain`);
      pen += g.advancePx;
    }
    approx(line.width, line.glyphs.reduce((s, g) => s + g.advancePx, 0), 1e-9, `${label}: line.width = folded sum`);
  }
}

test('M1292 unit contract @100px: 0.42em / .42em / 42px / 42 / "42" are all 42px per cluster', () => {
  // 'AB': advances [10,10], two clusters -> folded width 2 * (10 + 42) = 104.
  for (const ls of ['0.42em', '.42em', '42px', 42, '42', '+0.42em', ' 0.42em ', '42PX', '0.42EM']) {
    const r = layout('AB', { fontSizePx: 100, letterSpacing: ls });
    assert.equal(r.letterSpacing, 42, `resolved letterSpacing for ${JSON.stringify(ls)}`);
    assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [52, 52], `folded steps for ${JSON.stringify(ls)}`);
    assert.equal(r.lines[0].width, 104, `folded width for ${JSON.stringify(ls)}`);
    assertPenInvariants(r, `unit ${JSON.stringify(ls)}`);
  }
});

test('M1292 unit contract: em scales with the element font size, not by a fixed factor', () => {
  const at20 = layout('AB', { fontSizePx: 20, letterSpacing: '0.42em' });
  approx(at20.letterSpacing, 8.4, 1e-9, '0.42em @20px');
  approx(at20.lines[0].width, 36.8, 1e-9, '2 * (10 + 8.4) @20px');
  assert.equal(layout('AB', { fontSizePx: 20, letterSpacing: '1em' }).letterSpacing, 20);
  assert.equal(layout('AB', { fontSizePx: 20, letterSpacing: '0.2em' }).letterSpacing, 4);
  assert.equal(layout('AB', { fontSizePx: 20, letterSpacing: '.5em' }).letterSpacing, 10);
  // font.fontSize (the style-layer alias) feeds the same em resolution.
  const viaAlias = layoutText({
    text: 'AB',
    font: { fontSize: 100 },
    lineHeightPx: 20,
    letterSpacing: '0.42em',
    metricsProvider: makeProvider(),
  });
  assert.equal(viaAlias.letterSpacing, 42, 'em resolves against font.fontSize too');
});

test('M1292 unit contract: rem resolves against the 16px root, never the element font size', () => {
  // Production callers fold rem to px upstream (resolver remBase, root
  // defaults to 16); the raw-string path here must not fall through to the
  // em branch (which made 1rem @100px worth 100px before this fix).
  assert.equal(layout('AB', { fontSizePx: 100, letterSpacing: '1rem' }).letterSpacing, 16);
  assert.equal(layout('AB', { fontSizePx: 100, letterSpacing: '2rem' }).letterSpacing, 32);
  assert.equal(layout('AB', { fontSizePx: 100, letterSpacing: '0.42rem' }).letterSpacing, 6.72);
  assert.equal(layout('AB', { fontSizePx: 20, letterSpacing: '1rem' }).letterSpacing, 16, 'rem ignores element fontSize');
  assert.equal(layout('AB', { fontSizePx: 100, letterSpacing: '0.42REM' }).letterSpacing, 6.72, 'unit is case-insensitive');
  // wordSpacing shares parsePxNumber, so the same rem rule holds there.
  const ws = layout('A B', { fontSizePx: 100, wordSpacing: '1rem' });
  assert.equal(ws.wordSpacing, 16);
  assert.deepEqual(ws.lines[0].glyphs.map((g) => g.advancePx), [10, 20, 10], 'space: 4 + wordSpacing 16');
});

test('M1292 input contract: bare numbers are px (callers pre-fold em) and are never re-read as em', () => {
  // The resolver/layout-options/font-engine chain delivers px numbers; a
  // bare 0.42 must stay 0.42px even at fontSize 100 (no multiplier heuristic
  // for letterSpacing, unlike lineHeight).
  const numeric = layout('AB', { fontSizePx: 100, letterSpacing: 0.42 });
  assert.equal(numeric.letterSpacing, 0.42);
  approx(numeric.lines[0].width, 20.84, 1e-9, '2 * (10 + 0.42px)');
  assert.equal(layout('AB', { fontSizePx: 100, letterSpacing: '0.42' }).letterSpacing, 0.42, 'bare numeric string is px too');
  assert.equal(layout('AB', { fontSizePx: 100, letterSpacing: '50%' }).letterSpacing, 50, '% resolves against own font size');
  assert.equal(layout('AB', { fontSizePx: 100, letterSpacing: '-2px' }).letterSpacing, -2, 'negatives are kept');
  assert.equal(layout('AB', { fontSizePx: 100, letterSpacing: '-0.5em' }).letterSpacing, -50);
});

test('M1292 unit contract: normal / empty / invalid letter-spacing degrade to 0', () => {
  for (const ls of ['normal', '', 'abc', undefined]) {
    const r = layout('AB', { fontSizePx: 100, letterSpacing: ls });
    assert.equal(r.letterSpacing, 0, `letterSpacing ${JSON.stringify(ls)}`);
    assert.equal(r.lines[0].width, 20, `no folded step for ${JSON.stringify(ls)}`);
  }
});

test('M1292 center @0.42em: offset = (container - foldedWidth)/2 with no extra letterSpacing shift', () => {
  // fontSize 100, ls '0.42em' = 42px. 'AB' folded width 104 in 1000px:
  // first pen (1000 - 104) / 2 = 448. Any double-counted adjustment would
  // move it to 427 (trimmed) or 469 (extra +ls/2) — both are wrong per M940.
  const r = layout('AB', { fontSizePx: 100, letterSpacing: '0.42em', textAlign: 'center', width: 1000 });
  const line = r.lines[0];
  assert.equal(line.width, 104);
  assert.deepEqual(line.glyphs.map((g) => g.advancePx), [52, 52]);
  assert.deepEqual(line.glyphs.map((g) => g.x), [448, 500]);
  assert.equal(line.x, 448);
  approx(line.x + line.width / 2, 500, 1e-9, 'folded-extent centre = container centre');
  approx(line.glyphs[0].x + (line.width - 42) / 2, 479, 1e-9, 'ink centre = container centre - ls/2');
  assertPenInvariants(r, 'center 0.42em');
});

test('M1292 center: single-character line still folds the trailing step into the alignment extent', () => {
  // One cluster: width = 10 + 42 = 52. Centered in 1000px the pen is
  // (1000 - 52) / 2 = 474 — exactly ls/2 = 21 left of the trimmed-model pen
  // 495, and the ink centre sits at 479 = 500 - 21.
  const r = layout('A', { fontSizePx: 100, letterSpacing: '0.42em', textAlign: 'center', width: 1000 });
  const line = r.lines[0];
  assert.equal(line.glyphs.length, 1);
  assert.equal(line.width, 52);
  assert.deepEqual(line.glyphs.map((g) => g.x), [474]);
  approx(line.glyphs[0].x + 10 / 2, 479, 1e-9, 'single-glyph ink centre = container centre - ls/2');
  assertPenInvariants(r, 'center single char 0.42em');

  const right = layout('A', { fontSizePx: 100, letterSpacing: '0.42em', textAlign: 'right', width: 1000 });
  assert.equal(right.lines[0].x, 948, 'right: 1000 - 52 (folded right edge flush, no trim)');
  approx(right.lines[0].x + 10, 958, 1e-9, 'ink right edge = container right - ls');
  assertPenInvariants(right, 'right single char 0.42em');
});

test('M1292 width: letter-spacing is folded once per grapheme cluster, including the last one', () => {
  // 'e' + combining acute is ONE cluster: steps [10, 0 + 42] for the cluster
  // tail, then 'x' [52]. Folded width 10 + 42 + 52 = 104 — two clusters, two
  // letterSpacing steps, even though there are three code points.
  const r = layout('e\u0301x', { fontSizePx: 100, letterSpacing: '0.42em' });
  assert.deepEqual(r.lines[0].glyphs.map((g) => g.advancePx), [10, 42, 52]);
  assert.equal(r.lines[0].width, 104);
  assertPenInvariants(r, 'combining cluster 0.42em');

  // Internal space is a cluster too and additionally takes wordSpacing.
  const spaced = layout('A B', { letterSpacing: 5, wordSpacing: 3 });
  assert.deepEqual(spaced.lines[0].glyphs.map((g) => g.advancePx), [15, 12, 15], 'A 10+5, space 4+5+3, B 10+5');
  assert.equal(spaced.lines[0].width, 42);
  const wsEm = layout('A B', { fontSizePx: 20, wordSpacing: '0.5em' });
  assert.equal(wsEm.wordSpacing, 10);
  assert.deepEqual(wsEm.lines[0].glyphs.map((g) => g.advancePx), [10, 14, 10], 'space: 4 + wordSpacing 10');
});

test('M1292 trailing spaces: folded modes trim them, preserved modes fold their own steps', () => {
  // normal: trailing collapsible space is trimmed before measuring, so the
  // centred extent is 'AB' only (30) and the offset is (100 - 30) / 2 = 35.
  const normal = layout('AB ', { letterSpacing: 5, textAlign: 'center', width: 100 });
  assert.equal(normal.lines[0].text, 'AB');
  assert.equal(normal.lines[0].width, 30);
  assert.equal(normal.lines[0].x, 35);
  assertPenInvariants(normal, 'normal trailing space');

  // pre / pre-wrap: preserved spaces stay on the line, each folding its own
  // letterSpacing step (space advance 4 + ls 5 = 9).
  const pre = layout('AB  ', { letterSpacing: 5, whiteSpace: 'pre' });
  assert.equal(pre.lines[0].text, 'AB  ');
  assert.deepEqual(pre.lines[0].glyphs.map((g) => g.advancePx), [15, 15, 9, 9]);
  assert.equal(pre.lines[0].width, 48);
  assertPenInvariants(pre, 'pre trailing spaces');

  const preWrapCenter = layout('AB ', { letterSpacing: 5, whiteSpace: 'pre-wrap', textAlign: 'center', width: 100 });
  assert.equal(preWrapCenter.lines[0].width, 39, '15 + 15 + 9: preserved space folds too');
  assert.equal(preWrapCenter.lines[0].x, 30.5, '(100 - 39) / 2');
  assertPenInvariants(preWrapCenter, 'pre-wrap trailing space centered');

  // A line of only collapsible spaces folds to an empty zero-width line; in
  // pre mode the same text keeps three folded space steps (3 * 9 = 27).
  const onlyNormal = layout('   ', { letterSpacing: 5 });
  assert.equal(onlyNormal.lines[0].width, 0);
  assert.equal(onlyNormal.lines[0].glyphs.length, 0);
  const onlyPre = layout('   ', { letterSpacing: 5, whiteSpace: 'pre' });
  assert.equal(onlyPre.lines[0].width, 27);
  assertPenInvariants(onlyPre, 'pre only spaces');
});

test('M1292 wrap: CJK soft-break decisions count the folded trailing step per cluster', () => {
  // fontSize 100, ls '0.25em' = 25px, CJK advance 16 -> step 41 per char.
  // maxWidth 82 fits exactly two folded steps (41 + 41, trailing included).
  const fit = layout('你好世界', { fontSizePx: 100, letterSpacing: '0.25em', maxWidth: 82 });
  assert.deepEqual(fit.lines.map((l) => l.text), ['你好', '世界']);
  assert.deepEqual(fit.lines.map((l) => l.width), [82, 82]);
  assertPenInvariants(fit, 'CJK wrap fit @82');

  const miss = layout('你好世界', { fontSizePx: 100, letterSpacing: '0.25em', maxWidth: 81 });
  assert.deepEqual(miss.lines.map((l) => l.text), ['你', '好', '世', '界'], 'one px short: one folded step per line');
  assert.deepEqual(miss.lines.map((l) => l.width), [41, 41, 41, 41]);

  const three = layout('你好世界', { fontSizePx: 100, letterSpacing: '0.25em', maxWidth: 123 });
  assert.deepEqual(three.lines.map((l) => l.text), ['你好世', '界'], '123 = 3 * 41 folded steps fit');
});
