import test from 'node:test';
import assert from 'node:assert/strict';
import { el, text, layout } from './helpers.mjs';
import { layoutTree, createJsLayout } from '../../src/air-layout/js-layout.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { TEXT_ALIGN } from '../../src/air-contracts/style-contract.mjs';

// M1437: real air-font layoutText measurer with deterministic synthetic
// advances (space 0.28em, lowercase/other 0.5em, uppercase 0.62em, digits
// 0.55em, CJK/full-width 1em) — pure arithmetic, identical on every
// platform/CI, no OS font files.
const WS_NAMES = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'pre-wrap'];
function realAdvance(face, cp) {
  if (cp >= 0x2e80) return face.sizePx;
  if (cp === 0x20) return face.sizePx * 0.28;
  if (cp >= 0x41 && cp <= 0x5a) return face.sizePx * 0.62;
  if (cp >= 0x30 && cp <= 0x39) return face.sizePx * 0.55;
  return face.sizePx * 0.5;
}
function makeRealMeasurer() {
  const calls = [];
  const fn = (input) => {
    calls.push(input);
    const style = input.style || {};
    const sizePx = Number.isFinite(style.fontSize) && style.fontSize > 0 ? style.fontSize : 16;
    const lineHeightPx = Number.isFinite(style.lineHeight) && style.lineHeight > 0 ? style.lineHeight : 20;
    const ta = style.textAlign;
    const textAlign = ta === TEXT_ALIGN.CENTER ? 'center'
      : (ta === TEXT_ALIGN.RIGHT || ta === TEXT_ALIGN.END) ? 'right' : 'left';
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
        getAdvance: realAdvance,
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
const ADV = { space: (s) => s * 0.28, lower: (s) => s * 0.5, upper: (s) => s * 0.62, digit: (s) => s * 0.55, cjk: (s) => s };
const LH = Math.fround(19.2); // default StyleRecord line-height at 16px
const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;

test('block flow: auto width fills containing block, children stack vertically', () => {
  const a = el({ height: 50 });
  const b = el({ height: 40 });
  const root = el({ width: 300 }, [a, b]);
  const res = layout(root);
  assert.equal(res.source, 'js');
  const r = res.nodes.get(root);
  assert.deepEqual(r, {
    x: 0, y: 0, w: 300, h: 90,
    contentX: 0, contentY: 0, contentW: 300, contentH: 90,
    lines: [], clipRect: null,
  });
  assert.equal(res.nodes.get(a).w, 300);
  assert.equal(res.nodes.get(a).h, 50);
  assert.equal(res.nodes.get(a).y, 0);
  assert.equal(res.nodes.get(b).y, 50);
  assert.equal(res.nodes.get(b).h, 40);
});

test('block flow: root auto width fills viewport width', () => {
  const root = el({}, [el({ height: 10 })]);
  const res = layout(root, { viewport: { width: 640, height: 480 } });
  assert.equal(res.nodes.get(root).w, 640);
  assert.equal(res.nodes.get(root).h, 10);
});

test('block flow: adjacent margins collapse (mb 10 + mt 20 -> 20 gap)', () => {
  const a = el({ height: 50, marginBottom: 10 });
  const b = el({ height: 40, marginTop: 20 });
  const root = el({ width: 300 }, [a, b]);
  const res = layout(root);
  // CSS2.1 §8.3.1: adjoining sibling margins collapse to max(10, 20) = 20 ->
  // b.y = A bottom 50 + 20 = 70; root.h = 50 + 20 + 40 = 110.
  assert.equal(res.nodes.get(a).y, 0);
  assert.equal(res.nodes.get(b).y, 70);
  assert.equal(res.nodes.get(root).h, 110);
});

test('block flow: padding and border expand content-box children and offset content origin', () => {
  const c = el({ width: 100, height: 50, padding: 10, border: 2 });
  const root = el({ width: 300 }, [c]);
  const res = layout(root);
  const box = res.nodes.get(c);
  assert.equal(box.w, 124);
  assert.equal(box.h, 74);
  assert.equal(box.contentX, 12);
  assert.equal(box.contentY, 12);
  assert.equal(box.contentW, 100);
  assert.equal(box.contentH, 50);
  assert.equal(res.nodes.get(root).h, 74);
});

test('box-sizing: border-box width/height include padding and border', () => {
  const c = el({ boxSizing: 'border-box', width: 100, height: 50, padding: 10, border: 2 });
  const root = el({ width: 300 }, [c]);
  const res = layout(root);
  const box = res.nodes.get(c);
  assert.equal(box.w, 100);
  assert.equal(box.h, 50);
  assert.equal(box.contentX, 12);
  assert.equal(box.contentY, 12);
  assert.equal(box.contentW, 76);
  assert.equal(box.contentH, 26);
});

test('percent width resolves against containing block content width', () => {
  const c = el({ width: '50%', height: 10 });
  const mid = el({ width: 200, padding: 20 }, [c]);
  const root = el({ width: 400 }, [mid]);
  const res = layout(root);
  assert.equal(res.nodes.get(mid).contentW, 200);
  assert.equal(res.nodes.get(c).w, 100);
  assert.equal(res.nodes.get(c).contentX, 20);
});

test('percent height resolves against definite containing block content height', () => {
  const c = el({ width: 10, height: '50%' });
  const mid = el({ boxSizing: 'border-box', width: 100, height: 100, padding: 10 }, [c]);
  const root = el({ width: 100 }, [mid]);
  const res = layout(root);
  assert.equal(res.nodes.get(mid).contentH, 80);
  assert.equal(res.nodes.get(c).h, 40);
});

test('percent height against auto-height parent resolves to auto (content height)', () => {
  const inner = el({ height: 30 });
  const c = el({ height: '50%' }, [inner]);
  const root = el({ width: 200 }, [c]);
  const res = layout(root);
  assert.equal(res.nodes.get(c).h, 30);
  assert.equal(res.nodes.get(root).h, 30);
});

test('min-width / max-width constraints (max default UNIT.NONE means uncapped)', () => {
  const capped = el({ width: 200, maxWidth: 120 });
  const raised = el({ width: 20, minWidth: 60 });
  const uncapped = el({ width: 250 });
  const root = el({ width: 300 }, [capped, raised, uncapped]);
  const res = layout(root);
  assert.equal(res.nodes.get(capped).w, 120);
  assert.equal(res.nodes.get(raised).w, 60);
  assert.equal(res.nodes.get(uncapped).w, 250);
});

test('min-height / max-height constraints', () => {
  const maxed = el({ height: 200, maxHeight: 100 });
  const mined = el({ height: 10, minHeight: 30 });
  const root = el({ width: 100 }, [maxed, mined]);
  const res = layout(root);
  assert.equal(res.nodes.get(maxed).h, 100);
  assert.equal(res.nodes.get(mined).h, 30);
  assert.equal(res.nodes.get(root).h, 130);
});

test('negative margin-bottom pulls the next block up', () => {
  const a = el({ height: 40, marginBottom: -10 });
  const b = el({ height: 30 });
  const root = el({ width: 100 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(b).y, 30);
  assert.equal(res.nodes.get(root).h, 60);
});

test('display:none subtree produces no LayoutBox entries', () => {
  const a = el({ height: 20 });
  const inner = el({ height: 5 });
  const hidden = el({ display: 'none', height: 50 }, [inner]);
  const b = el({ height: 30 });
  const root = el({ width: 100 }, [a, hidden, b]);
  const res = layout(root);
  assert.equal(res.nodes.has(hidden), false);
  assert.equal(res.nodes.has(inner), false);
  assert.equal(res.nodes.get(b).y, 20);
  assert.equal(res.nodes.get(root).h, 50);
  assert.equal(res.stats.nodeCount, 3);
});

test('inline-block items flow horizontally and wrap onto next line', () => {
  const a = el({ display: 'inline-block', width: 40, height: 20 });
  const b = el({ display: 'inline-block', width: 40, height: 20 });
  const c = el({ display: 'inline-block', width: 40, height: 20 });
  const root = el({ width: 100 }, [a, b, c]);
  const res = layout(root);
  // CSS2.1 §10.8.1: each empty 20px inline-block has its baseline at the
  // bottom margin edge (ascent 20, descent 0); the default 16/19.2 parent strut
  // adds descent (19.2-16)/2 + 0.2*16 = 4.8 below the baseline -> line box =
  // 20 + 4.8 = 24.8 (f32 24.800000381469727). c wraps to line 2 at y = 24.8.
  assert.deepEqual([res.nodes.get(a).x, res.nodes.get(a).y], [0, 0]);
  assert.deepEqual([res.nodes.get(b).x, res.nodes.get(b).y], [40, 0]);
  assert.deepEqual([res.nodes.get(c).x, res.nodes.get(c).y], [0, 24.800000381469727]);
  assert.equal(res.nodes.get(root).h, 49.60000076293946);
});

test('inline-block shrink-to-fit width when width is auto', () => {
  const inner = el({ width: 30, height: 10 });
  const ib = el({ display: 'inline-block', padding: 5 }, [inner]);
  const root = el({ width: 200 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 40);
  assert.equal(res.nodes.get(ib).h, 20);
});

test('inline text + inline-block mix wraps between runs', () => {
  const measureTextRun = makeRealMeasurer();
  const t1 = text('ab');
  const ib = el({ display: 'inline-block', width: 30, height: 20 });
  const t2 = text('cd');
  const ib2 = el({ display: 'inline-block', width: 40, height: 20 });
  const root = el({ width: 100 }, [t1, ib, t2, ib2]);
  const res = layout(root, { measureTextRun });
  const abW = 2 * ADV.lower(16); // 'ab' at 2 * 0.5em(16)
  assert.deepEqual([res.nodes.get(t1).x, res.nodes.get(t1).w, res.nodes.get(t1).h], [0, abW, LH]);
  assert.ok(approx(res.nodes.get(ib).x, abW), `ib x ${res.nodes.get(ib).x}`);
  assert.ok(approx(res.nodes.get(t2).x, abW + 30), `t2 x ${res.nodes.get(t2).x}`);
  // Line 1 holds text (19.2 line box, ascent 14.4) + a 20px empty inline-block
  // (baseline = bottom margin edge, ascent 20, descent 0): shared ascent 20 +
  // max descent (strut 4.800000381469727) = 24.800000381469727. ib2 wraps to
  // line 2 at 24.800000381469727; line 2 is likewise 24.800000381469727 tall,
  // so root.h = 2 * 24.800000381469727 = 49.60000076293946 (double).
  assert.equal(res.nodes.get(ib2).x, 0);
  assert.equal(res.nodes.get(ib2).y, 24.800000381469727);
  assert.equal(res.nodes.get(root).h, 49.60000076293946);
  assert.equal(res.stats.measuredTextNodes, 2);
  assert.equal(measureTextRun.calls.length, 2);
});

test('M1437 real metrics: mixed CJK+Latin run advances CJK at 1em, Latin at 0.5em (not uniform 10px)', () => {
  const m = makeRealMeasurer();
  const t = text('ab中文cd');
  const root = el({ width: 400 }, [t]);
  const res = layout(root, { measureTextRun: m });
  const tb = res.nodes.get(t);
  const mixedW = 4 * ADV.lower(16) + 2 * ADV.cjk(16); // ab cd lowercase + 2 CJK
  assert.ok(approx(tb.w, mixedW), `mixed width ${tb.w} === ${mixedW}`);
  assert.ok(!approx(tb.w, 6 * 10), 'uniform 10px/glyph would give 60');
  assert.deepEqual(tb.lines.map((l) => [l.x, l.y, l.w, l.h]), [[0, 0, mixedW, LH]]);
});

test('M1437 real metrics: uppercase and digit advances differ from lowercase on the same run', () => {
  const m = makeRealMeasurer();
  const t = text('AB12');
  const root = el({ width: 400 }, [t]);
  const res = layout(root, { measureTextRun: m });
  const expected = 2 * ADV.upper(16) + 2 * ADV.digit(16);
  assert.ok(approx(res.nodes.get(t).w, expected), `upper+digit width ${res.nodes.get(t).w} === ${expected}`);
});

test('display:inline element ignores width/height and shrink-wraps content', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', width: 999, height: 999 }, [inner]);
  const root = el({ width: 200 }, [span]);
  const res = layout(root);
  assert.equal(res.nodes.get(span).w, 50);
  assert.equal(res.nodes.get(span).h, 12);
});

test('inline text node uses measureTextRun width/height and absolute line boxes', () => {
  const measureTextRun = ({ text: value }) => ({
    width: 120,
    height: 40,
    lines: [
      { x: 0, y: 0, w: 100, h: 20 },
      { x: 0, y: 20, w: 80, h: 20 },
    ],
  });
  const t = text('hello world');
  const root = el({ width: 200, padding: 5 }, [t]);
  const res = layout(root, { measureTextRun });
  const tb = res.nodes.get(t);
  assert.equal(tb.x, 5);
  assert.equal(tb.y, 5);
  assert.equal(tb.w, 120);
  assert.equal(tb.h, 40);
  assert.deepEqual(tb.lines, [
    { x: 5, y: 5, w: 100, h: 20 },
    { x: 5, y: 25, w: 80, h: 20 },
  ]);
  assert.equal(res.nodes.get(root).h, 50);
  assert.equal(res.nodes.get(root).contentH, 40);
  assert.equal(res.stats.measuredTextNodes, 1);
});

test('measureTextRun receives text, style snapshot and raw record', () => {
  let seen = null;
  const measureTextRun = (input) => {
    seen = input;
    return { width: 10, height: 20 };
  };
  const t = text('xyz', { fontSize: 18, lineHeight: 22 });
  const root = el({ width: 100 }, [t]);
  layout(root, { measureTextRun });
  assert.equal(seen.text, 'xyz');
  assert.equal(seen.style.fontSize, 18);
  assert.equal(seen.style.lineHeight, 22);
  assert.equal(seen.record, t.record);
});

test('text without measureTextRun uses deterministic fallback estimate', () => {
  const t = text('abcde', { fontSize: 16, lineHeight: 19.2 });
  const root = el({ width: 200 }, [t]);
  const res = layout(root);
  const tb = res.nodes.get(t);
  assert.equal(tb.w, 40);
  // lineHeight 经 f32 槽位读取为 19.200000762939453
  assert.equal(tb.h, Math.fround(19.2));
  assert.deepEqual(tb.lines, [{ x: 0, y: 0, w: 40, h: Math.fround(19.2) }]);
  assert.equal(res.nodes.get(root).h, Math.fround(19.2));
  assert.equal(res.stats.measuredTextNodes, 0);
});

test('explicit height smaller than content keeps box height and lets children overflow', () => {
  const child = el({ height: 50 });
  const root = el({ width: 100, height: 30 }, [child]);
  const res = layout(root);
  assert.equal(res.nodes.get(root).h, 30);
  assert.equal(res.nodes.get(root).contentH, 30);
  assert.equal(res.nodes.get(child).h, 50);
});

test('empty text nodes are skipped without producing a box', () => {
  const t = text('');
  const root = el({ width: 100 }, [t]);
  const res = layout(root);
  assert.equal(res.nodes.has(t), false);
  assert.equal(res.nodes.get(root).h, 0);
  assert.equal(res.stats.nodeCount, 1);
});

test('nested blocks use parent content box as containing block', () => {
  const leaf = el({ width: '100%', height: 10 });
  const mid = el({ boxSizing: 'border-box', width: 150, padding: 10, border: 5 }, [leaf]);
  const root = el({ width: 300 }, [mid]);
  const res = layout(root);
  const m = res.nodes.get(mid);
  assert.equal(m.x, 0);
  assert.equal(m.w, 150);
  assert.equal(m.contentX, 15);
  assert.equal(m.contentW, 120);
  const l = res.nodes.get(leaf);
  assert.equal(l.x, 15);
  assert.equal(l.w, 120);
});

test('createJsLayout instance layoutTree accepts options.measureTextRun', () => {
  const engine = createJsLayout();
  const t = { type: 'text', text: 'hello' };
  const root = el({ width: 100 }, [t]);
  const res = engine.layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 100, height: 100 },
    measureTextRun: ({ text: v }) => ({ width: v.length * 7, height: 14 }),
  });
  assert.equal(res.nodes.get(t).w, 35);
  assert.equal(res.nodes.get(t).h, 14);
});

test('standalone layoutTree export works with getStyleRecord and viewport', () => {
  const t = text('hey');
  const root = el({ width: 100 }, [t]);
  const res = layoutTree(root, {
    getStyleRecord: (n) => n.record || null,
    viewport: { width: 100, height: 100 },
    measureTextRun: ({ text: v }) => ({ width: v.length * 10, height: 20 }),
  });
  assert.equal(res.nodes.get(t).w, 30);
  assert.equal(res.source, 'js');
});
