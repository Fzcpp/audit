import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout } from './helpers.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';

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
