import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout } from './helpers.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../../src/air-contracts/style-contract.mjs';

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

test('M940: fruit-ninja button shape — CJK span keeps one line at its flex base', () => {
  // <button inline-flex gap:10> <span>开始斩击</span> <kbd>Enter</kbd> </button>
  // fontSize 15, letterSpacing 1.2 -> run 64.80 (4 * (15 + 1.2)); trimmed
  // M710 width was 63.60, which then wrapped the span at its own base.
  const FS = { fontSize: 15, lineHeight: 18, letterSpacing: 1.2 };
  const label = text('开始斩击', FS);
  const span = el({ display: 'inline', ...FS }, [label]);
  const kbdText = text('Enter', { fontSize: 12, lineHeight: 18 });
  const kbd = el({ display: 'inline-flex', paddingLeft: 5, paddingRight: 5 }, [kbdText]);
  const button = el(
    { display: 'inline-flex', gapX: 10, ...FS },
    [span, kbd],
  );
  setAlign(button, 'center');
  const res = layout(button, { measureTextRun: realMeasurer, viewport: { width: 1000, height: 900 } });

  const spanBox = res.nodes.get(span);
  const labelBox = res.nodes.get(label);
  assert.ok(spanBox && labelBox, 'span and label boxes exist');
  assert.equal(labelBox.lines.length, 1, 'label must stay on one line (M927 wrap regression)');
  assert.ok(approx(labelBox.h, 18), `label height one line, got ${labelBox.h}`);
  assert.ok(approx(labelBox.w, 64.8), `label width keeps untrimmed trailing ls (64.8), got ${labelBox.w}`);
  assert.ok(approx(spanBox.w, labelBox.w), `span box follows the untrimmed width ${spanBox.w} vs ${labelBox.w}`);
  assert.ok(approx(labelBox.trailingTrim || 0, 1.2), `trailingTrim recorded, got ${labelBox.trailingTrim}`);
  const kbdBox = res.nodes.get(kbd);
  assert.ok(kbdBox && approx(kbdBox.y, spanBox.y), 'kbd stays on the same flex line');
});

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

test('M940: nowrap text never soft-wraps on a trimmed width (exact fit)', () => {
  // 'AB' ls 5 -> untrimmed 35. A flex base of 35 must hold one nowrap line;
  // the old trimmed base (30) forced either a wrap or ellipsis clipping.
  const FS = { fontSize: 10, lineHeight: 20, letterSpacing: 5, whiteSpace: 'nowrap' };
  const label = text('AB', FS);
  const child = el({}, [label]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 35, height: 40, ...FS }, [child]);
  const res = layout(root, { measureTextRun: foldingMeasurer(15, 20) });
  const lb = res.nodes.get(label);
  assert.ok(lb);
  assert.equal(lb.lines.length, 1, 'nowrap stays one line at exact fit');
  assert.equal(lb.w, 35, 'untrimmed width survives as the flex base');
  assert.equal(lb.h, 20);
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

test('M940: resize wider recentres on the untrimmed extent (centered glyphs track Chrome)', () => {
  const FS = { fontSize: 10, lineHeight: 20, letterSpacing: 2 };
  const build = (width, align) => {
    const t = text('AB', FS);
    const root = el({ width, ...FS }, [t]);
    setAlign(root, align);
    return { t, res: layout(root, { measureTextRun: foldingMeasurer(15, 20) }) };
  };
  const a = build(100, 'center');
  const b = build(200, 'center');
  assert.equal(a.res.nodes.get(a.t).x, 34, '100px center: (100-32)/2 = 34');
  assert.equal(b.res.nodes.get(b.t).x, 84, '200px center: (200-32)/2 = 84');
  assert.equal(a.res.nodes.get(a.t).w, 32);
  assert.equal(b.res.nodes.get(b.t).w, 32, 'box width independent of container');

  // Right-aligned CJK @15px ls1.2 (folded 64.8) in 200px: Chrome pen 135.19.
  const FS_CJK = { fontSize: 15, lineHeight: 18, letterSpacing: 1.2 };
  const cjk = text('开始斩击', FS_CJK);
  const rightBox = el({ width: 200, ...FS_CJK }, [cjk]);
  setAlign(rightBox, 'right');
  const resR = layout(rightBox, { measureTextRun: realMeasurer });
  const cjkBox = resR.nodes.get(cjk);
  assert.ok(cjkBox.lines.every((l) => Math.abs(l.x - 135.2) < 1e-6) || Math.abs(cjkBox.x - 135.2) < 1e-6,
    `right-aligned CJK starts at 200 - 64.8 = 135.2 (Chrome 135.19), got box.x=${cjkBox.x} line0.x=${cjkBox.lines[0]?.x}`);
});

test('M940: negative letter-spacing keeps box width and untrimmed alignment extent', () => {
  // ls=-6, advance 120/char (brick-title shape): 'AB' folds to 234.
  // Chrome keeps 234 in the inline box AND aligns on the 234 advance sum:
  // in a 1000px centered container the first glyph origin is (1000-234)/2 = 383
  // (review-verified in headless Chrome), not 380.
  const FS = { fontSize: 120, lineHeight: 101, letterSpacing: -6 };
  const t = text('AB', FS);
  const root = el({ width: 1000, ...FS }, [t]);
  setAlign(root, 'center');
  const res = layout(root, { measureTextRun: foldingMeasurer(120, 101) });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  assert.equal(tb.w, 234, 'box width stays the folded extent');
  assert.equal(tb.x, 383, 'alignment extent is untrimmed 234 -> lead (1000-234)/2 = 383');
  assert.ok(approx(tb.trailingTrim || 0, -6), 'negative trailingTrim still recorded informationally');
});
