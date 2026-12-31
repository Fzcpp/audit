import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout } from './helpers.mjs';
import { STYLE_U32, TEXT_ALIGN, writeStyleU32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';

// M1437: deterministic real layoutText measurer (space 0.28em, lowercase
// 0.5em, uppercase 0.62em, digits 0.55em, CJK/full-width 1em). Pure Node,
// identical advances on every platform.
const WS_NAMES = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'pre-wrap'];
function makeRealMeasurer() {
  const calls = [];
  const fn = (input) => {
    calls.push(input);
    const style = input.style || {};
    const sizePx = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
    const lineHeightPx = Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : 20;
    const ta = style.textAlign;
    const textAlign = ta === TEXT_ALIGN.CENTER ? 'center'
      : (ta === TEXT_ALIGN.RIGHT || ta === TEXT_ALIGN.END) ? 'right'
      : ta === TEXT_ALIGN.JUSTIFY ? 'justify' : 'left';
    const wsRaw = style.whiteSpace;
    const whiteSpace = typeof wsRaw === 'string'
      ? (wsRaw === 'break-spaces' ? 'pre-wrap' : wsRaw)
      : (WS_NAMES[wsRaw] || 'normal');
    const mw = Number.isFinite(input.maxWidth) ? input.maxWidth : input.availableWidth;
    const r = layoutText({
      text: String(input.text ?? ''),
      font: { sizePx },
      letterSpacing: Number.isFinite(style.letterSpacing) ? style.letterSpacing : 0,
      lineHeightPx,
      whiteSpace,
      textAlign,
      ...(Number.isFinite(mw) && mw >= 0 ? { maxWidth: mw } : {}),
      metricsProvider: {
        getAdvance: (face, cp) => {
          if (cp >= 0x2e80) return face.sizePx;
          if (cp === 0x20) return face.sizePx * 0.28;
          if (cp >= 0x41 && cp <= 0x5a) return face.sizePx * 0.62;
          if (cp >= 0x30 && cp <= 0x39) return face.sizePx * 0.55;
          return face.sizePx * 0.5;
        },
        getMetrics: () => ({ ascentPx: 0.88 * sizePx, descentPx: 0.12 * sizePx, lineGapPx: 0 }),
        getKern: () => 0,
      },
    });
    return {
      width: r.width,
      height: r.height,
      lines: r.lines.map((l) => ({ x: l.x, y: l.y, w: l.width, h: l.height })),
    };
  };
  fn.calls = calls;
  return fn;
}
const S = 16;
const ADV = { space: S * 0.28, lower: S * 0.5, upper: S * 0.62, digit: S * 0.55, cjk: S };
const LH = Math.fround(19.2);
const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const FS20 = { fontSize: 16, lineHeight: 20 };
function runLen(s) {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x2e80) w += ADV.cjk;
    else if (cp === 0x20) w += ADV.space;
    else if (cp >= 0x41 && cp <= 0x5a) w += ADV.upper;
    else if (cp >= 0x30 && cp <= 0x39) w += ADV.digit;
    else w += ADV.lower;
  }
  return w;
}
function splitWords(s) {
  return s.split(' ').filter(Boolean);
}

function rect(res, node) {
  const b = res.nodes.get(node);
  return b ? [b.x, b.y, b.w, b.h] : null;
}

const ALIGN_MAP = { center: TEXT_ALIGN.CENTER, right: TEXT_ALIGN.RIGHT, end: TEXT_ALIGN.END, justify: TEXT_ALIGN.JUSTIFY, left: TEXT_ALIGN.LEFT };

function setAlign(node, align) {
  writeStyleU32(node.record, STYLE_U32.TEXT_ALIGN, ALIGN_MAP[align]);
}

// Min-content probe via a 'min-content 1fr' grid track (M605 G2 pattern):
// the second item's x equals the track width = widest unbreakable piece.
function minContentOf(value) {
  const m = makeRealMeasurer();
  const t = text(value, FS20);
  const b = el({ width: 5, height: 5 });
  const grid = el({ display: 'grid', width: 400 }, [t, b]);
  const root = el({ width: 400 }, [grid]);
  const res = layout(root, {
    measureTextRun: m,
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content 1fr', justifyContent: 'start' } : null),
  });
  return res.nodes.get(b).x;
}

// ---------------------------------------------------------------------------
// M817-1/R2 (P1-1): text-align settles per PHYSICAL line. Wrapped lines of
// unequal width must offset by their own line frame, not by one box-uniform
// dx. Discriminating case: 'hello world foo' in 100px wraps to 50/90 lines —
// a uniform shift (widest line at dx) leaves line 1 at 5, the correct
// per-line centre puts it at 25.
// ---------------------------------------------------------------------------

const AB_W = runLen('AB'); // 2 * 0.62em
test('text-align center: unequal wrapped lines center PER LINE (P1-1)', () => {
  // 'hello world foo' at 16px with real advances in 60px wraps to
  // 'hello'/'world'/'foo' (the narrow container forces three lines).
  // Per-line centre is each line's own (60-w)/2; a box-uniform dx from the
  // widest line would misplace the shorter lines.
  const t = text('hello world foo', FS20);
  const root = el({ width: 60 }, [t]);
  setAlign(root, 'center');
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  const widths = ['hello', 'world', 'foo'].map(runLen);
  const xs = widths.map((w) => (60 - w) / 2);
  assert.equal(tb.lines.length, 3);
  assert.deepEqual(tb.lines.map((l) => [l.x, l.w]), xs.map((x, i) => [x, widths[i]]));
  // Box refit covers both shifted line frames.
  assert.ok(approx(tb.x, Math.min(...xs)), `box x ${tb.x}`);
  assert.ok(approx(tb.w, Math.max(...widths)), `box w ${tb.w}`);
});

test('text-align right: unequal wrapped lines right-align PER LINE (P1-1)', () => {
  const t = text('hello world foo', FS20);
  const root = el({ width: 60 }, [t]);
  setAlign(root, 'right');
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  const tb = res.nodes.get(t);
  assert.ok(tb);
  const widths = ['hello', 'world', 'foo'].map(runLen);
  const xs = widths.map((w) => 60 - w);
  assert.deepEqual(tb.lines.map((l) => [l.x, l.w]), xs.map((x, i) => [x, widths[i]]));
  assert.ok(approx(tb.x, Math.min(...xs)), `box x ${tb.x}`);
});

test('text-align unset (left default): line stays at the inline start', () => {
  const t = text('AB');
  const root = el({ width: 100 }, [t]);
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  assert.equal(res.nodes.get(t).x, 0);
});

// ---------------------------------------------------------------------------
// M817-2/R2 (P1-2): kinsoku attachment, correct direction only.
// - A word STARTING with a prohibit-start/end char merges LEFT (space
//   included): 'AB · CD' piece 'AB ·'; 'bar (foo' piece 'bar (foo'.
// - A word ENDING with a prohibit-start char does NOT absorb the next
//   word: 'hello. world' breaks legally at the space (min-content 60 =
//   'hello.', not the merged 120).
// - U+00B7 (fruit-ninja separator) is in FALLBACK_PROHIBIT_START.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// M817-3: CJK narrow text must not break per-character in a flex column
// (fruit-ninja mobile mode-card names). A flex item whose content is a
// single CJK word ('经典') must keep its min-content width; the flex base
// must be the full word, not 1 char.
// ---------------------------------------------------------------------------

test('flex: CJK label keeps full word width as flex base (no per-char break)', () => {
  const label = text('经典', FS20);
  const child = el({}, [label]);
  const root = el({ display: 'flex', flexDirection: 'row', width: 100, height: 40 }, [child]);
  const res = layout(root, { measureTextRun: makeRealMeasurer() });
  const box = res.nodes.get(label);
  assert.ok(box);
  // '经典' = 2 CJK * 1em(16) = 32px, one line.
  assert.equal(box.lines.length, 1);
  assert.deepEqual([box.x, box.y, box.w, box.h], [0, 0, 2 * ADV.cjk, 20]);
});
