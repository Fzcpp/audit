import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout } from './helpers.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../../src/air-contracts/style-contract.mjs';

// ---------------------------------------------------------------------------
// M993 (evidence M937/M962/M967): collapsed space advance loss and premature
// inline/flex wrapping.
//
// Root cause reproduced offline with the real air-font measurer
// (font-engine semantics: layoutText width, center/right bounded measures
// return a container-wide alignment box with glyphs offset in the line
// frame, lone/trailing collapsed spaces trim to 0):
// - measureText adopted the container-wide bounded width (880) as the run
//   extent, so inline packing wrapped every following sibling (flippy
//   title-en: FLIPPY KNIFE · 一刀入木 in an 880px centered <p> broke at
//   y=18/36 although the total advance is ~324px), and the packing cursor
//   added the frame offset a second time.
// - measureCollapsedSpace kept a lone-space measure that disagreed with
//   the flanked ('X X') space advance whenever the host returned a
//   positive but wrong width, and the fallback wrap measured the space
//   with the same edge-trimmed probe (spaceW == 0 -> 等级 1 lost its
//   space, 最高 <b>0</b> rendered 最高0 under trimming hosts).
// Fix: normalize single-line host-aligned bounded measures to the run
// extent (line.w, offset zeroed), pack by frame extent, and measure the
// fallback space separator flanked. M940 rules stay green: trailing
// letter-spacing remains untrimmed/informational only.
// ---------------------------------------------------------------------------

function makeMP(sizePx) {
  return {
    getAdvance: (face, cp) => face.sizePx,
    getMetrics: () => ({ ascentPx: 90, descentPx: 20, lineGapPx: 0 }),
    getKern: () => 0,
  };
}

// font-engine measureText semantics over the real layoutText: width is the
// layoutText result width (container-wide for bounded center/right), lines
// carry per-line x/w.
function fontEngineMeasurer(input) {
  const { text: t, style, maxWidth } = input;
  const sizePx = style?.fontSize || 16;
  const ta = style?.textAlign;
  const taStr = ta === TEXT_ALIGN.CENTER ? 'center'
    : (ta === TEXT_ALIGN.RIGHT || ta === TEXT_ALIGN.END) ? 'right' : 'left';
  const ws = typeof style?.whiteSpace === 'string' ? style.whiteSpace : 'normal';
  const r = layoutText({
    text: t,
    font: { sizePx },
    letterSpacing: style?.letterSpacing || 0,
    lineHeightPx: style?.lineHeight || 20,
    whiteSpace: ws,
    textAlign: taStr,
    ...(Number.isFinite(maxWidth) && maxWidth > 0 ? { maxWidth } : {}),
    metricsProvider: makeMP(sizePx),
  });
  return {
    width: r.width,
    height: r.height,
    lines: r.lines.map((l) => ({ x: l.x, y: l.y, w: l.width, h: l.height })),
  };
}

function setAlign(node, align) {
  const map = { center: TEXT_ALIGN.CENTER, right: TEXT_ALIGN.RIGHT, left: TEXT_ALIGN.LEFT };
  writeStyleU32(node.record, STYLE_U32.TEXT_ALIGN, map[align]);
}

function rect(res, node) {
  const b = res.nodes.get(node);
  return b ? [b.x, b.y, b.w, b.h] : null;
}

const approx = (actual, expected, eps = 1e-6) => Math.abs(actual - expected) <= eps;

test('M993: flippy title-en stays one line in 880px centered <p> (host-aligned bounded width)', () => {
  // FLIPPY KNIFE <span>·</span> 一刀入木, fontSize 12, letter-spacing .42em.
  // Every glyph advances 12 + 5.04 = 17.04; the host-trimmed run text is
  // 'FLIPPY KNIFE · 一刀入木' (19 glyphs incl. 2 spaces) = 323.76.
  const FS = { fontSize: 12, lineHeight: 18, letterSpacing: 5.04 };
  const t1 = text('FLIPPY KNIFE ', FS);
  const dot = text('·', FS);
  const span = el({ display: 'inline', ...FS }, [dot]);
  const t2 = text(' 一刀入木', FS);
  const p = el({ width: 880, ...FS }, [t1, span, t2]);
  for (const n of [p, t1, dot, t2]) setAlign(n, 'center');
  const res = layout(p, { measureTextRun: fontEngineMeasurer, viewport: { width: 1000, height: 900 } });
  const b1 = res.nodes.get(t1);
  const bd = res.nodes.get(dot);
  const b2 = res.nodes.get(t2);
  assert.ok(b1 && bd && b2, 'all three runs placed');
  assert.equal(res.nodes.get(p).h, 18, 'title-en must stay on one line (no premature wrap)');
  assert.ok(approx(b1.w, 204.48), `lead run keeps its own extent, got ${b1.w}`);
  assert.ok(approx(bd.w, 17.04), `middot run extent, got ${bd.w}`);
  assert.ok(approx(b2.w, 68.16), `tail run extent, got ${b2.w}`);
  assert.ok(approx(bd.x, b1.x + b1.w), 'middot packs immediately after the lead run');
  assert.ok(approx(b2.x, bd.x + bd.w), 'tail packs immediately after the middot');
  assert.equal(b1.y, 0);
  assert.equal(bd.y, 0);
  assert.equal(b2.y, 0);
  // Centered row: total extent 289.68 (204.48 + 17.04 + 68.16; the lead
  // run's trailing space is edge-trimmed by the host) in 880.
  assert.ok(approx(b1.x, (880 - 289.68) / 2), `centered lead, got ${b1.x}`);
});

test('M993: right-aligned multi-run row packs by frame extent (no container-wide advance)', () => {
  // A right-aligned bounded host returns width==maxWidth with a right-flush
  // frame for every run; packing must advance by the frame extent w, never
  // x + w, in both the wrap check and the cursor. The whole row then stays
  // on one line and finishes flush right (M993 r2, review P2).
  const FS = { fontSize: 12, lineHeight: 18, letterSpacing: 5.04 };
  const t1 = text('FLIPPY KNIFE ', FS);
  const dot = text('·', FS);
  const span = el({ display: 'inline', ...FS }, [dot]);
  const t2 = text(' 一刀入木', FS);
  const p = el({ width: 880, ...FS }, [t1, span, t2]);
  for (const n of [p, t1, dot, t2]) setAlign(n, 'right');
  const res = layout(p, { measureTextRun: fontEngineMeasurer, viewport: { width: 1000, height: 900 } });
  const b1 = res.nodes.get(t1);
  const bd = res.nodes.get(dot);
  const b2 = res.nodes.get(t2);
  assert.ok(b1 && bd && b2, 'all three runs placed');
  assert.equal(res.nodes.get(p).h, 18, 'tail run must stay on the first line (one-line height)');
  assert.equal(b1.y, 0, 'lead run stays on the first row');
  assert.equal(bd.y, 0, 'middot stays on the first row');
  assert.equal(b2.y, 0, 'tail run stays on the first row');
  assert.ok(approx(b2.x + b2.w, 880), `row finishes flush right, got ${b2.x + b2.w}`);
  assert.ok(approx(bd.x, b1.x + b1.w), `middot packs immediately after the lead run, got dot=${bd.x} lead=${b1.x}+${b1.w}`);
  assert.ok(approx(b2.x, bd.x + bd.w), `tail packs immediately after the middot, got tail=${b2.x} dot=${bd.x}+${bd.w}`);
  assert.ok(approx(b1.x, 880 - 289.68), `right-aligned lead, got ${b1.x}`);
});

test('M993: brick hud span 最高 <b>0</b> keeps trailing space advance (centered flex)', () => {
  // .hud-sub flex gap:6px; <span>最高 <b>0</b></span> at 10px ls .5em-ish.
  // '最高 ' trims to 最高 (21px: 2 * 10.5) unbounded, but mid-line the
  // collapsed space before <b> must still advance 10.5 before the 0.
  const FS = { fontSize: 10, lineHeight: 15, letterSpacing: 0.5 };
  const t = text('最高 ', FS);
  const zt = text('0', FS);
  const b = el({ display: 'inline', ...FS }, [zt]);
  const span = el({ display: 'inline', ...FS }, [t, b]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 300, gapX: 6, ...FS }, [span]);
  setAlign(root, 'center'); setAlign(span, 'center'); setAlign(t, 'center'); setAlign(zt, 'center');
  const res = layout(root, { measureTextRun: fontEngineMeasurer });
  const tb = res.nodes.get(t);
  const zb = res.nodes.get(zt);
  assert.ok(tb && zb);
  assert.equal(res.nodes.get(root).h, 15, 'span stays on one flex line');
  assert.ok(approx(zb.x, tb.x + tb.w), `0 packs right after 最高 (space advance kept in run), got t=${tb.x}+${tb.w} z=${zb.x}`);
  assert.ok(approx(res.nodes.get(span).w, 31.5), `span max-content 21 + 10.5 = 31.5, got ${res.nodes.get(span).w}`);
});

test('M993: crossy 等级 <b>1</b> split runs keep space advance and one line (centered flex)', () => {
  const FS = { fontSize: 13, lineHeight: 20, letterSpacing: 1.82 };
  const t = text('等级 ', FS);
  const zt = text('1', FS);
  const b = el({ display: 'inline', ...FS }, [zt]);
  const child = el({ ...FS }, [t, b]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 500, ...FS }, [child]);
  setAlign(root, 'center'); setAlign(child, 'center'); setAlign(t, 'center'); setAlign(zt, 'center');
  const res = layout(root, { measureTextRun: fontEngineMeasurer });
  const tb = res.nodes.get(t);
  const zb = res.nodes.get(zt);
  assert.ok(tb && zb);
  assert.equal(res.nodes.get(root).h, 20, '等级 1 stays on one line');
  assert.ok(approx(zb.x, tb.x + tb.w), '1 packs after 等级-space run');
  assert.ok(approx(res.nodes.get(child).w, 44.46), `child max-content 29.64 + 14.82, got ${res.nodes.get(child).w}`);
});

test('M993: deterministic fallback — trimming host keeps mid-line space width in wrap packing', () => {
  // Host that trims edge spaces (lone ' ' -> 0, trailing space dropped)
  // like layoutText, but never wraps by maxWidth: js-layout fallback must
  // still count the flanked space when packing words.
  const trimMeasurer = ({ text: t, style }) => {
    const fs = style?.fontSize || 16;
    const ls = style?.letterSpacing || 0;
    const trimmed = t.replace(/^[ \t]+|[ \t]+$/g, '');
    let w = 0;
    for (const ch of trimmed) w += fs + ls;
    return { width: w, height: style?.lineHeight || 20, lines: [{ x: 0, y: 0, w, h: style?.lineHeight || 20 }] };
  };
  // 'aa bb' at the default 16px font: glyph advance 16, so words are 32,
  // the flanked space is 16, and the full run is 80. It fits 80 exactly
  // and wraps at 79; without the space advance it would still fit at 79.
  const t1 = text('aa bb');
  const root1 = el({ width: 80 }, [t1]);
  const res1 = layout(root1, { measureTextRun: trimMeasurer });
  assert.equal(res1.nodes.get(t1).lines.length, 1, 'aa bb fits 80 with its space');
  assert.ok(approx(res1.nodes.get(t1).w, 80));
  const t2 = text('aa bb');
  const root2 = el({ width: 79 }, [t2]);
  const res2 = layout(root2, { measureTextRun: trimMeasurer });
  assert.equal(res2.nodes.get(t2).lines.length, 2, 'aa bb wraps at 79 because the space counts');
  assert.deepEqual(res2.nodes.get(t2).lines.map((l) => l.w), [32, 32]);
});

test('M993: collapsed space node between inline siblings advances flanked width (letter-spacing folded)', () => {
  // Separate whitespace text node + letter-spacing: the collapsed space
  // advance is space glyph (13) + ls (1.82) = 14.82, matching the flanked
  // 'X X' derivation; the following glyph packs after it on the same line.
  const FS = { fontSize: 13, lineHeight: 20, letterSpacing: 1.82 };
  const t = text('等级', FS);
  const ws = text(' ', FS);
  const zt = text('1', FS);
  const b = el({ display: 'inline', ...FS }, [zt]);
  const child = el({ ...FS }, [t, ws, b]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 500, ...FS }, [child]);
  setAlign(root, 'center'); setAlign(child, 'center'); setAlign(t, 'center'); setAlign(ws, 'center'); setAlign(zt, 'center');
  const res = layout(root, { measureTextRun: fontEngineMeasurer });
  const wb = res.nodes.get(ws);
  const zb = res.nodes.get(zt);
  assert.ok(wb && zb, 'collapsed space box exists mid-line');
  // Host-aligned bounded measure reports the alignment-box extent for the
  // space run ('X X' probe under center alignment at the flex base); the
  // synthesized separator is the flanked advance 44.46 - 14.82 - 13 = 16.64
  // (space glyph 13 + ls measured with the host's own folding).
  assert.ok(approx(wb.w, 16.64), `collapsed space advance flanked incl. ls, got ${wb.w}`);
  assert.equal(res.nodes.get(root).h, 20, 'one line');
});

test('M993: clash mb-text flex column — small keeps one line at column max-content (centered)', () => {
  const FSb = { fontSize: 16, lineHeight: 20, letterSpacing: 1.28 };
  const FSs = { fontSize: 12, lineHeight: 16, letterSpacing: 0.48 };
  const btext = text('玩法', FSb);
  const b = el({ display: 'inline', ...FSb }, [btext]);
  const stext = text('规则与操作', FSs);
  const small = el({ display: 'inline', ...FSs }, [stext]);
  const mbtext = el({ display: 'flex', flexDirection: 'column', gapY: 1 }, [b, small]);
  const btn = el({ display: 'flex', flexDirection: 'row' }, [mbtext]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 400 }, [btn]);
  for (const n of [root, btn, mbtext, b, small, btext, stext]) setAlign(n, 'center');
  const res = layout(root, { measureTextRun: fontEngineMeasurer });
  const sb = res.nodes.get(stext);
  assert.ok(sb);
  assert.equal(sb.lines.length, 1, 'small text must not wrap its last char at column width');
  assert.ok(approx(sb.w, 62.4), `small extent 5 * 12.48, got ${sb.w}`);
  assert.ok(approx(res.nodes.get(mbtext).w, 62.4), 'column max-content follows the widest item');
});

test('M993: M940 trailing letter-spacing stays untrimmed under the normalization', () => {
  // Guard: the host-aligned normalization must not reintroduce trimming.
  // '开始斩击' @15px ls1.2 folded extent 64.8 stays the box width and the
  // exact-fit flex base holds one centered line.
  const FS = { fontSize: 15, lineHeight: 18, letterSpacing: 1.2 };
  const label = text('开始斩击', FS);
  const span = el({ display: 'inline', ...FS }, [label]);
  const kbdText = text('Enter', { fontSize: 12, lineHeight: 18 });
  const kbd = el({ display: 'inline-flex', paddingLeft: 5, paddingRight: 5 }, [kbdText]);
  const button = el({ display: 'inline-flex', gapX: 10, ...FS }, [span, kbd]);
  setAlign(button, 'center'); setAlign(span, 'center'); setAlign(label, 'center');
  const res = layout(button, { measureTextRun: fontEngineMeasurer, viewport: { width: 1000, height: 900 } });
  const lb = res.nodes.get(label);
  assert.ok(lb);
  assert.equal(lb.lines.length, 1, 'exact-fit base must not soft-wrap');
  assert.ok(approx(lb.w, 64.8), `untrimmed folded extent kept, got ${lb.w}`);
  assert.ok(approx(lb.trailingTrim || 0, 1.2), `trailingTrim informational, got ${lb.trailingTrim}`);
  assert.ok(approx(res.nodes.get(kbd).y, res.nodes.get(span).y), 'kbd stays on the same flex line');
});
