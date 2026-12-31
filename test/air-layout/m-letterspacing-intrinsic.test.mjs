import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout } from './helpers.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

// ---------------------------------------------------------------------------
// M940 (M927 option a): trailing letter-spacing never shrinks `measured.width`.
// The M710 subtraction (64.80 -> 63.60 for `开始斩击`) fed back as the span's
// own flex base / wrap limit and forced a CJK soft wrap. Chrome keeps the
// folded extent (advance + ls on the last glyph) in the inline box AND in the
// line-alignment extent: for `开始斩击` @15px ls1.2 (folded extent 64.81) in a
// 200px container Chrome puts the span rect and first glyph pen at x=135.19
// (right) and x=67.59 (center) — i.e. 200 - 64.81 and (200 - 64.81)/2, with
// NO ls or ls/2 shift. `trailingTrim` is recorded informationally only.
// ---------------------------------------------------------------------------

function setAlign(node, align) {
  const map = { center: TEXT_ALIGN.CENTER, right: TEXT_ALIGN.RIGHT, end: TEXT_ALIGN.END, left: TEXT_ALIGN.LEFT };
  writeStyleU32(node.record, STYLE_U32.TEXT_ALIGN, map[align]);
}

// Host measurer over the real text-layout engine: CJK/full-width advance =
// fontSize (face.sizePx), ls folded into every cluster advance (incl. the
// last), so `开始斩击` @15px ls1.2 = 4 * 16.2 = 64.80. Arity-2 getAdvance so
// layoutText passes (face, codePoint).
function makeMP(sizePx) {
  return {
    getAdvance: (face, cp) => face.sizePx,
    getMetrics: () => ({ ascentPx: 90, descentPx: 20, lineGapPx: 0 }),
    getKern: () => 0,
  };
}
function realMeasurer(input) {
  const { text: t, style, maxWidth } = input;
  const sizePx = style?.fontSize || 16;
  const r = layoutText({
    text: t,
    font: { sizePx },
    letterSpacing: style?.letterSpacing || 0,
    lineHeightPx: style?.lineHeight || 20,
    whiteSpace: typeof style?.whiteSpace === 'string' ? style.whiteSpace : 'normal',
    ...(Number.isFinite(maxWidth) ? { maxWidth } : {}),
    metricsProvider: makeMP(sizePx),
  });
  return {
    width: r.rect.width,
    height: r.rect.height,
    lines: r.lines.map((l) => ({ x: l.x, y: l.y, w: l.width, h: l.height })),
  };
}

// Synthetic folding measurer: every char advances 15, plus one trailing ls
// (so 'AB' @ ls 2 measures 2*15 + 2 = 32, matching Chrome's Range/span width).
function foldingMeasurer(advance = 15, lineH = 20) {
  return ({ text: t, style }) => {
    const ls = style?.letterSpacing || 0;
    const w = t.length ? t.length * advance + ls : 0;
    return { width: w, height: lineH, lines: [{ x: 0, y: 0, w, h: lineH }] };
  };
}

const approx = (actual, expected, eps = 1e-6) => Math.abs(actual - expected) <= eps;

test('M940: center-aligned single line — Chrome centres untrimmed extent, box untrimmed', () => {
  // 'AB' @advance 15, ls 2 -> folded extent 32. In a 100px container Chrome
  // puts first glyph pen at (100 - 32)/2 = 34 (review-verified headless
  // Chrome Range rects), NOT (100 - 30)/2 = 35.
  const FS = { fontSize: 10, lineHeight: 20, letterSpacing: 2 };
  const t = text('AB', FS);
  const root = el({ width: 100, ...FS }, [t]);
  setAlign(root, 'center');
  const res = layout(root, { measureTextRun: foldingMeasurer(15, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.equal(tb.w, 32, 'box keeps the folded trailing ls');
  assert.equal(tb.x, 34, 'centre aligns the untrimmed extent (32), matching Chrome');
  assert.equal(tb.lines[0].x, 34);
});

test('M940: right-aligned single line — Chrome aligns untrimmed extent right edge', () => {
  const FS = { fontSize: 10, lineHeight: 20, letterSpacing: 2 };
  const t = text('AB', FS);
  const root = el({ width: 100, ...FS }, [t]);
  setAlign(root, 'right');
  const res = layout(root, { measureTextRun: foldingMeasurer(15, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  // Untrimmed extent 32 flush right: first glyph pen at 100 - 32 = 68 (Chrome).
  assert.equal(tb.w, 32, 'box keeps the folded trailing ls');
  assert.equal(tb.x, 68, 'right edge aligns the untrimmed extent, matching Chrome');
  assert.equal(tb.lines[0].x + tb.lines[0].w, 100, 'box right edge flush with container');
});

test('M940: multi-run centered line uses untrimmed extents uniformly (bare text + inline span)', () => {
  // Bare text 'AB' (32 box) + inline <span>CD</span> (32 box): total row
  // extent 64, so in 104px Chrome puts the lead at (104 - 64)/2 = 20.
  // Both DOM shapes (li.kind 'text' and 'element') align identically.
  const FS = { fontSize: 10, lineHeight: 20, letterSpacing: 2 };
  const t1 = text('AB', FS);
  const t2 = text('CD', FS);
  const span2 = el({ display: 'inline', ...FS }, [t2]);
  const root = el({ width: 104, ...FS }, [t1, span2]);
  setAlign(root, 'center');
  const res = layout(root, { measureTextRun: foldingMeasurer(15, 20) });
  const b1 = res.nodes.get(t1);
  const b2 = res.nodes.get(t2);
  const s2 = res.nodes.get(span2);
  assert.ok(b1 && b2 && s2);
  assert.equal(b1.w, 32);
  assert.equal(b2.w, 32);
  assert.equal(s2.w, 32);
  assert.equal(b1.x, 20, 'lead = (104 - 64) / 2 on untrimmed row extent');
  assert.equal(s2.x, 20 + 32);
  assert.equal(b2.x, s2.x, 'text inside rightmost inline span shifts with its span');
  assert.equal(b2.x + b2.w, 84, 'rightmost span right edge = lead 20 + untrimmed extent 64');

  // Two bare text runs behave identically to text + inline span.
  const u1 = text('AB', FS);
  const u2 = text('CD', FS);
  const root2 = el({ width: 104, ...FS }, [u1, u2]);
  setAlign(root2, 'center');
  const res2 = layout(root2, { measureTextRun: foldingMeasurer(15, 20) });
  assert.equal(res2.nodes.get(u1).x, 20);
  assert.equal(res2.nodes.get(u2).x, 52);
});

test('M940: exact-fit flex base never wraps centered CJK text (host-aligning measurer)', () => {
  // Host measurer that self-aligns inside maxWidth AND wraps at maxWidth
  // (layoutText): even there, maxWidth == untrimmed width must give 1 line.
  const FS = { fontSize: 15, lineHeight: 18, letterSpacing: 1.2 };
  const label = text('开始斩击', FS);
  const span = el({ display: 'inline', ...FS }, [label]);
  const button = el({ display: 'inline-flex', gapX: 10, ...FS }, [span]);
  setAlign(button, 'center');
  const res = layout(button, { measureTextRun: realMeasurer, viewport: { width: 1000, height: 900 } });
  const lb = res.nodes.get(label);
  assert.ok(lb);
  assert.equal(lb.lines.length, 1, 'exact-fit base must not soft-wrap');
  assert.ok(lb.w >= 64.8 - 1e-9, `width >= 64.8, got ${lb.w}`);
});
