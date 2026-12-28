// M1222 regression (revised after rev-m1222-qjt r1): letter-spaced,
// center/right-aligned lines must align on the FOLDED (untrimmed) extent —
// the same width reported as line.width — exactly as Chrome does and as
// the in-tree M940 contract (audit/src/air-layout/js-layout.mjs
// trailingTrim note; audit/test/air-layout/m-letterspacing-intrinsic.test.mjs)
// already pins for the js-layout host. layoutText alignment and the
// intrinsic/finishLine authority must not disagree by host shape.
//
// Why the r1 trimmed model was wrong (discriminating evidence, no Chrome):
// - M940 headless-Chrome Range rects: `开始斩击` @15px ls1.2 (folded extent
//   64.8125) in 200px -> first-glyph pen 67.59 (center) / 135.19 (right),
//   i.e. (200-64.81)/2 and 200-64.81 with NO ls or ls/2 shift; 'AB' @15px
//   ls2 in 100px -> pen 34 (center) / 68 (right) on the untrimmed extent 32.
// - FN .title-en (games/fruit-ninja/site/styles.css:386-387) has
//   letter-spacing:.42em AND text-indent:.42em inside .start-inner
//   { width:min(880px,100%), text-align:center }. The M1213 original ink
//   bbox (x394..606, centre 500.0) is predicted EQUALLY by the untrimmed
//   model plus text-indent (a centred first line shifts by indent/2 =
//   ls/2), so FN cannot distinguish trimmed vs untrimmed alignment; the
//   indent == letter-spacing is the author's standard compensation for
//   Blink including trailing letter-spacing in the centred width.
// - BB .title-en (games/brick-breaker/site/styles.css:417ff) sits in
//   .brand { max-width:620px } left-aligned inside the 720px .shell —
//   there is no centred line; M1213 measured ink starts at the same left
//   edge (x141) in original and AIR.
// - Coherence: an unbounded centred line must report line.x === 0
//   (any nonzero unbounded x reads as host-aligned in js-layout and
//   breaks its exact-fit reuse which requires lines[0].x ≈ 0).
//
// The residual ~390px FN AIR off-canvas displacement (M1213) is a
// host-alignment/paint-origin wiring issue outside this file's scope;
// these tests pin only the in-scope text-layout alignment contract:
// pens advance uniformly by advancePx (folded steps), line.width is the
// folded sum, and center/right offsets use that same folded width, so
// the folded-extent centre sits exactly on the container centre while
// the ink centre sits ls/2 to the left (centre) — the Chrome geometry
// that text-indent:.42em compensates in FN.
//
// All assertions below use a deterministic fake provider (Latin 10px,
// space 4px, CJK 16px) so the expected values are exact.
import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutText } from '../../src/air-font/text-layout.mjs';

function makeProvider() {
  return {
    getAdvance(face, cp) {
      if (cp === 0x20) return 4;
      if (cp > 0x2e80) return 16;
      return 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
}

function layout(text, options = {}) {
  return layoutText({
    text,
    font: { sizePx: 16 },
    lineHeightPx: 20,
    metricsProvider: makeProvider(),
    ...options,
  });
}

function approx(actual, expected, eps = 1e-9, label = '') {
  assert.ok(Math.abs(actual - expected) <= eps, `${label} expected ${expected}, got ${actual}`);
}

// Repo invariants: pens advance by advancePx (folded steps incl. trailing
// ls on the last cluster), line.width is the folded sum.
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

test('M1222 center: letter-spaced line aligns on the folded extent (M940 untrimmed model)', () => {
  // 'AB' @ ls=2: advances [12,12], folded/alignment extent 24.
  // In a 100px container the first pen is (100-24)/2 = 38 (NOT 39 = trimmed).
  // The folded-extent centre (38+12) sits on 50; the ink centre (excluding
  // the trailing ls step) sits at 49 = 50 - ls/2 — Chrome's geometry, which
  // FN compensates with text-indent == letter-spacing.
  const r = layout('AB', { letterSpacing: 2, textAlign: 'center', width: 100 });
  const line = r.lines[0];
  assert.equal(line.glyphs.length, 2);
  assert.deepEqual(line.glyphs.map((g) => g.advancePx), [12, 12], 'folded steps unchanged');
  assert.deepEqual(line.glyphs.map((g) => g.x), [38, 50], 'pens evenly spaced, offset uses untrimmed extent');
  assert.equal(line.width, 24, 'line.width keeps the folded trailing step');
  assert.equal(line.x, 38);
  assert.equal(r.rect.width, 100);
  approx(line.x + line.width / 2, 50, 1e-9, 'folded-extent centre = container centre');
  approx(line.glyphs[0].x + (line.width - 2) / 2, 49, 1e-9, 'ink centre = container centre - ls/2');
  assertPenInvariants(r, 'center ls=2');
});

test('M1222 center: 0.2em / 4px / 8px letter-spacing align on the full folded width', () => {
  for (const [ls, label] of [[4, '4px (0.2em @20px)'], [8, '8px']]) {
    const r = layoutText({
      text: 'ABCD',
      font: { sizePx: 20 },
      lineHeightPx: 24,
      letterSpacing: ls,
      textAlign: 'center',
      width: 200,
      metricsProvider: makeProvider(),
    });
    const line = r.lines[0];
    const folded = 4 * (10 + ls);
    assert.equal(line.width, folded, `${label}: folded width`);
    for (let i = 1; i < line.glyphs.length; i += 1) {
      assert.equal(line.glyphs[i].x - line.glyphs[i - 1].x, 10 + ls, `${label}: uniform pitch`);
    }
    approx(line.x, (200 - folded) / 2, 1e-9, `${label}: centre offset uses untrimmed extent`);
    approx(line.glyphs[0].x + (folded - ls) / 2, 100 - ls / 2, 1e-9, `${label}: ink centre = container centre - ls/2`);
    assertPenInvariants(r, label);
  }
  const r = layoutText({
    text: 'ABCD',
    font: { sizePx: 20 },
    lineHeightPx: 24,
    letterSpacing: '0.2em',
    textAlign: 'center',
    width: 200,
    metricsProvider: makeProvider(),
  });
  assert.equal(r.letterSpacing, 4);
  approx(r.lines[0].x, (200 - 56) / 2, 1e-9, '0.2em centre offset uses untrimmed extent');
});

test('M1222 right/end: alignment uses the untrimmed extent (folded right edge flush)', () => {
  const r = layout('AB', { letterSpacing: 2, textAlign: 'right', width: 100 });
  const line = r.lines[0];
  assert.deepEqual(line.glyphs.map((g) => g.x), [76, 88], 'right offset = 100 - 24 (untrimmed), not 78');
  approx(line.x + line.width, 100, 1e-9, 'folded right edge flush with container');
  const last = line.glyphs[line.glyphs.length - 1];
  approx(last.x + last.advancePx - 2, 98, 1e-9, 'ink right edge = container right - ls');
  assertPenInvariants(r, 'right ls=2');
});

test('M1222 center: maxWidth-only alignment box also uses the untrimmed extent', () => {
  const r = layout('AB', { letterSpacing: 2, textAlign: 'center', maxWidth: 100 });
  assert.equal(r.lines[0].x, 38, 'offset against maxWidth uses folded extent 24');
  assert.equal(r.rect.width, 100);
  assertPenInvariants(r, 'center maxWidth ls=2');
});

test('M1222 center: negative letter-spacing aligns on the folded extent too', () => {
  // 'AB' @ ls=-2: advances [8,8], folded 16 -> offset (100-16)/2 = 42.
  const r = layout('AB', { letterSpacing: -2, textAlign: 'center', width: 100 });
  const line = r.lines[0];
  assert.deepEqual(line.glyphs.map((g) => g.advancePx), [8, 8]);
  assert.equal(line.width, 16);
  assert.equal(line.x, 42, '(100 - 16) / 2, no trailing-step adjustment');
  approx(line.glyphs[0].x + (line.width - (-2)) / 2, 51, 1e-9, 'ink centre = container centre - ls/2');
  assertPenInvariants(r, 'center ls=-2');
});

test('M1222: left alignment and zero letter-spacing are untouched', () => {
  const left = layout('AB', { letterSpacing: 2, textAlign: 'left', width: 100 });
  assert.equal(left.lines[0].x, 0);
  assert.deepEqual(left.lines[0].glyphs.map((g) => g.x), [0, 12]);

  const plain = layout('AB', { textAlign: 'center', width: 100 });
  assert.equal(plain.lines[0].x, 40, 'ls=0 centres on the full width (legacy exact)');
  assert.deepEqual(plain.lines[0].glyphs.map((g) => g.advancePx), [10, 10]);
});

test('M1222 center: multi-line pre text aligns each line on its folded width, empty lines keep offset 50', () => {
  const r = layout('AB\n\nC', {
    letterSpacing: 2,
    textAlign: 'center',
    width: 100,
    whiteSpace: 'pre',
  });
  assert.equal(r.lines.length, 3);
  assert.equal(r.lines[0].x, 38, 'AB: (100-24)/2');
  assert.equal(r.lines[0].width, 24);
  assert.equal(r.lines[1].width, 0);
  assert.equal(r.lines[1].x, 50);
  assert.equal(r.lines[1].glyphs.length, 0);
  assert.equal(r.lines[2].x, 44, 'C: (100-12)/2');
  assert.equal(r.lines[2].width, 12);
  assertPenInvariants(r, 'multi-line center ls=2');
});

test('M1222 center: wrapped lines align on the folded width of every soft-wrapped line', () => {
  const r = layout('AB CD', { letterSpacing: 5, textAlign: 'center', maxWidth: 39 });
  assert.deepEqual(r.lines.map((l) => l.text), ['AB', 'CD']);
  for (const line of r.lines) {
    assert.equal(line.width, 30, 'folded width kept');
    assert.equal(line.x, (39 - 30) / 2, 'centre offset uses untrimmed extent 30');
  }
  assertPenInvariants(r, 'wrapped center ls=5');
});

test('M1222 center: title-shaped mixed Latin/CJK line (fruit-ninja .title-en shape, no indent modelled)', () => {
  // FN shape at 11px: 'FRUIT NINJA · 一刀两断', ls 0.42em = 4.62px, container
  // 880px. Advances: Latin/mid 10, space 4, CJK 16 (fake provider scale).
  // Folded width = 11*10 + 3*4 + 4*16 + 18*4.62 = 269.16 (extent == width).
  // layoutText models no text-indent option: FN's CSS text-indent:.42em
  // shifts a centred first line by +ls/2 in Chrome, which is exactly the
  // compensation that makes the FN ink centre land on 440; without indent
  // the ink centre is 440 - ls/2 (see header). This test pins the
  // no-indent geometry that js-layout/intrinsic hosts share.
  const ls = 4.62;
  const r = layoutText({
    text: 'FRUIT NINJA · 一刀两断',
    font: { sizePx: 11 },
    lineHeightPx: 13,
    letterSpacing: ls,
    textAlign: 'center',
    width: 880,
    metricsProvider: makeProvider(),
  });
  const line = r.lines[0];
  assert.equal(line.glyphs.length, 18);
  approx(line.width, 269.16, 1e-9, 'folded width');
  approx(line.x, (880 - 269.16) / 2, 1e-9, 'centre offset from untrimmed extent');
  approx(line.x + line.width / 2, 440, 1e-9, 'folded-extent centre = container centre');
  approx(line.glyphs[0].x + (line.width - ls) / 2, 440 - ls / 2, 1e-9, 'ink centre = container centre - ls/2 (indent would add ls/2 back)');
  approx(line.glyphs[1].x - line.glyphs[0].x, 10 + ls, 1e-9, 'Latin pitch');
  approx(line.glyphs[17].x - line.glyphs[16].x, 16 + ls, 1e-9, 'CJK pitch');
  assertPenInvariants(r, 'title-en shape');
});

test('M1222 center: hidden Cf glyphs keep pen order and the folded extent', () => {
  // 'A' + ZWSP(hidden, advance 0) + 'B': folded width 12+0+12=24, offset 38.
  const r = layout('A\u200BB', { letterSpacing: 2, textAlign: 'center', width: 100 });
  const line = r.lines[0];
  assert.equal(line.width, 24);
  assert.equal(line.x, 38);
  assert.deepEqual(line.glyphs.map((g) => g.x), [38, 50, 50]);
  assert.deepEqual(line.glyphs.map((g) => g.advancePx), [12, 0, 12]);
  assertPenInvariants(r, 'hidden Cf mid ls=2');
});

test('M1222 center: combining-mark cluster aligns on the folded width (one extent per line)', () => {
  const provider = {
    getAdvance(face, cp) {
      if (cp === 0x0301) return 0;
      if (cp === 0x20) return 4;
      return 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  const r = layoutText({
    text: 'e\u0301x',
    font: { sizePx: 16 },
    lineHeightPx: 20,
    letterSpacing: 2,
    textAlign: 'center',
    width: 100,
    metricsProvider: provider,
  });
  const line = r.lines[0];
  assert.deepEqual(line.glyphs.map((g) => g.advancePx), [10, 2, 12]);
  assert.equal(line.width, 24);
  assert.equal(line.x, 38, 'offset from untrimmed folded width 24');
  assertPenInvariants(r, 'combining ls=2 center');
});

test('M1222: unbounded center/right report line.x === 0 (no ls/2 host-alignment phantom)', () => {
  // js-layout reads any nonzero unbounded lines[0].x as host-aligned and
  // its exact-fit reuse requires lines[0].x ≈ 0; the r1 trimmed extent
  // returned x = ls/2 = 1 here. Unbounded alignment box == content width,
  // so every line derived from the widest line starts at 0 / centred on it.
  const c = layout('AB', { letterSpacing: 2, textAlign: 'center' });
  assert.equal(c.lines[0].x, 0, 'unbounded centre: x===0');
  assert.deepEqual(c.lines[0].glyphs.map((g) => g.x), [0, 12]);
  assert.equal(c.rect.width, 24);

  const rr = layout('AB', { letterSpacing: 2, textAlign: 'right' });
  assert.equal(rr.lines[0].x, 0, 'unbounded right: x===0');
  assert.deepEqual(rr.lines[0].glyphs.map((g) => g.x), [0, 12]);

  const m = layout('AB\nC', { letterSpacing: 2, textAlign: 'center', whiteSpace: 'pre' });
  assert.equal(m.lines[0].x, 0, 'widest line starts at 0');
  assert.equal(m.lines[1].x, 6, 'narrower line centres within content width 24: (24-12)/2');
  assert.deepEqual(m.lines[1].glyphs.map((g) => g.x), [6]);
  assert.equal(m.rect.width, 24);
  assertPenInvariants(m, 'unbounded multi-line center ls=2');
});

test('M1222/M940 coherence: CJK run pens match the M940 Chrome-claimed untrimmed geometry', () => {
  // Same host shape as m-letterspacing-intrinsic's realMeasurer: advance =
  // fontSize, ls folded into every cluster. `开始斩击` @15px ls1.2 folds to
  // 64.8; Chrome (real metrics 64.8125) puts pens at 67.59/135.19 in 200px,
  // so with synthetic advances the exact expectations are 67.6/135.2 —
  // the trimmed model would give 68.2/136.4 and contradict M940.
  const provider = {
    // Arity-2 (face, cp) so layoutText passes the face through, as in
    // m-letterspacing-intrinsic's makeMP; a one-arg face-only function
    // would be probed as getAdvance(cp) and misread here.
    getAdvance(face, cp) { return face.sizePx; },
    getMetrics: () => ({ ascent: 12, descent: 4, lineGap: 0 }),
    getKern: () => 0,
  };
  const c = layoutText({
    text: '开始斩击',
    font: { sizePx: 15 },
    lineHeightPx: 20,
    letterSpacing: 1.2,
    textAlign: 'center',
    width: 200,
    metricsProvider: provider,
  });
  approx(c.lines[0].width, 64.8, 1e-9, 'folded extent');
  approx(c.lines[0].glyphs[0].x, 67.6, 1e-9, 'center pen on untrimmed extent (M940: 67.59 with real metrics)');

  const r = layoutText({
    text: '开始斩击',
    font: { sizePx: 15 },
    lineHeightPx: 20,
    letterSpacing: 1.2,
    textAlign: 'right',
    width: 200,
    metricsProvider: provider,
  });
  approx(r.lines[0].glyphs[0].x, 135.2, 1e-9, 'right pen on untrimmed extent (M940: 135.19 with real metrics)');
});

test('M1222: justify offsets stay 0 and folded widths are unchanged', () => {
  const r = layout('AB CD', { letterSpacing: 5, textAlign: 'justify', maxWidth: 100 });
  assert.equal(r.lines.length, 1);
  assert.equal(r.lines[0].x, 0, 'justify never offsets x');
  assert.equal(r.lines[0].width, 15 + 15 + 9 + 15 + 15);
  assertPenInvariants(r, 'justify ls=5');
});
