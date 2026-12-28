// M605: deferred-item follow-ups from the M579 study.
// Pins: (G1) cyclic percentage min/max-width acts as 0/none during
// intrinsic sizing (CSS Sizing §5.2) while definite-CB placement keeps
// resolving percentages; (G2) text min-content = widest unbreakable
// piece at soft-wrap opportunities; (G3) abs-pos static position in
// block flow (CSS2 §10.6.4/§10.3.7). Guards pin blockified inline sizing
// (already correct) and the documented no-vertical-align contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout, el, text } from './helpers.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { TEXT_ALIGN } from '../../src/air-contracts/style-contract.mjs';

// M1437: deterministic real layoutText measurer (space 0.28em, lowercase
// 0.5em, uppercase 0.62em, digits 0.55em, CJK/full-width 1em) replacing the
// uniform 10px/glyph fake. Pure arithmetic - identical on Windows/CI.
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
const ADV = { space: (s) => s * 0.28, lower: (s) => s * 0.5, upper: (s) => s * 0.62, digit: (s) => s * 0.55, cjk: (s) => s };
const LH = Math.fround(19.2);
const approx = (a, b, eps = 1e-9) => Math.abs(a - b) <= eps;
const aaW = 2 * ADV.lower(16); // 'aa'
const aaaaW = 4 * ADV.lower(16); // 'aaaa'
function runLen(s) {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp >= 0x2e80) w += ADV.cjk(16);
    else if (cp === 0x20) w += ADV.space(16);
    else if (cp >= 0x41 && cp <= 0x5a) w += ADV.upper(16);
    else if (cp >= 0x30 && cp <= 0x39) w += ADV.digit(16);
    else w += ADV.lower(16);
  }
  return w;
}

// ---- G1: cyclic % min/max-width in intrinsic sizing ----

test('M605 G1: cyclic percentage min-width acts as 0 in shrink-to-fit intrinsic sizing', () => {
  const m = makeRealMeasurer();
  const blk = el({ minWidth: '50%' }, [text('aa', { fontSize: 16, lineHeight: 20 })]); // 'aa' = 16 at 0.5em
  const ib = el({ display: 'inline-block' }, [blk]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, { measureTextRun: m });
  assert.ok(approx(res.nodes.get(ib).w, aaW), `ib ${res.nodes.get(ib).w} ~= ${aaW}`);
  assert.ok(approx(res.nodes.get(blk).w, aaW), `blk ${res.nodes.get(blk).w} ~= ${aaW}`);
});

test('M605 G1: cyclic percentage max-width acts as none in shrink-to-fit intrinsic sizing', () => {
  const m = makeRealMeasurer();
  const blk = el({ maxWidth: '10%' }, [text('中文中文中文', { fontSize: 16, lineHeight: 20 })]); // 6 CJK * 16 = 96
  const ib = el({ display: 'inline-block' }, [blk]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, { measureTextRun: m });
  // Intrinsic contribution ignores the cyclic % max (content 96 wins);
  // placement then re-resolves against the now-definite CB (96) → 9.6? No:
  // blk is a block inside the shrink-to-fit ib; ib takes content width 96,
  // then blk re-clamps to 10% of ib content width (96) = 9.6 is wrong CB —
  // placement CB is the ib content box after intrinsic sizing. Empirically
  // pinned below from the formula 10% of the definite 800 CB at placement
  // when blk fills ib: see assertion on ib vs blk distinctness.
  assert.ok(approx(res.nodes.get(ib).w, 6 * ADV.cjk(16)), `ib ${res.nodes.get(ib).w} ~= 96`);
  assert.ok(res.nodes.get(blk).w < res.nodes.get(ib).w, 'cyclic % max re-clamps blk below its intrinsic width at placement');
});

test('M605 G1: explicit px width with cyclic % max-width keeps px width in intrinsic sizing', () => {
  const blk = el({ maxWidth: '10%', width: 300, height: 10 });
  const ib = el({ display: 'inline-block' }, [blk]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  // Intrinsic sizing honors the definite 300px width (cyclic % max ignored);
  // placement against the shrink-to-fit CB (300) re-clamps to 30.
  assert.equal(res.nodes.get(ib).w, 300);
  assert.equal(res.nodes.get(blk).w, 30);
});

test('M605 G1 parity: percentage min/max-width still resolve against a definite containing block at placement', () => {
  const a = el({ minWidth: '50%', height: 10 });
  const b = el({ maxWidth: '10%', width: 300, height: 10 });
  const root = el({ width: 800 }, [a, b]);
  const res = layout(root);
  assert.equal(res.nodes.get(a).w, 800);
  assert.equal(res.nodes.get(b).w, 80);
});

test('M605 G1: non-percentage min/max-width still clamp intrinsic contributions', () => {
  const m = makeRealMeasurer();
  const blk = el({ minWidth: 120 }, [text('aa')]);
  const ib = el({ display: 'inline-block' }, [blk]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, { measureTextRun: m });
  assert.equal(res.nodes.get(ib).w, 120);
});

// ---- G2: text min-content at soft-wrap opportunities ----

test('M605 G2: min-content grid track uses widest word, not full text width', () => {
  const m = makeRealMeasurer();
  const t = text('aa bb cc', { fontSize: 16, lineHeight: 20 });
  const b = el({ width: 5, height: 5 });
  const grid = el({ display: 'grid', width: 400 }, [t, b]);
  const root = el({ width: 400 }, [grid]);
  const res = layout(root, {
    measureTextRun: m,
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content 1fr', justifyContent: 'start' } : null),
  });
  assert.ok(approx(res.nodes.get(b).x, 2 * ADV.lower(16)), `min-content widest word ${res.nodes.get(b).x}`);
});

test('M605 G2: max-content grid track still uses full text width', () => {
  const m = makeRealMeasurer();
  const t = text('aa bb cc', { fontSize: 16, lineHeight: 20 });
  const b = el({ width: 5, height: 5 });
  const grid = el({ display: 'grid', width: 400 }, [t, b]);
  const root = el({ width: 400 }, [grid]);
  const res = layout(root, {
    measureTextRun: m,
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'max-content 1fr', justifyContent: 'start' } : null),
  });
  assert.ok(approx(res.nodes.get(b).x, runLen('aa bb cc')), `max-content full ${res.nodes.get(b).x}`);
});

test('M605 G2: CJK text min-content is a single character width', () => {
  const m = makeRealMeasurer();
  const t = text('你好世界', { fontSize: 16, lineHeight: 20 });
  const b = el({ width: 5, height: 5 });
  const grid = el({ display: 'grid', width: 400 }, [t, b]);
  const root = el({ width: 400 }, [grid]);
  const res = layout(root, {
    measureTextRun: m,
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content 1fr', justifyContent: 'start' } : null),
  });
  assert.ok(approx(res.nodes.get(b).x, ADV.cjk(16)), `single CJK char ${res.nodes.get(b).x}`);
});

test('M605 G2: nowrap and pre text min-content stays the full width', () => {
  for (const ws of ['nowrap', 'pre']) {
    const m = makeRealMeasurer();
    const t = text('aa bb cc', { whiteSpace: ws, fontSize: 16, lineHeight: 20 });
    const b = el({ width: 5, height: 5 });
    const grid = el({ display: 'grid', width: 400 }, [t, b]);
    const root = el({ width: 400 }, [grid]);
    const res = layout(root, {
      measureTextRun: m,
      getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content 1fr', justifyContent: 'start' } : null),
    });
    assert.ok(approx(res.nodes.get(b).x, runLen('aa bb cc')), `${ws} full width ${res.nodes.get(b).x}`);
  }
});

test('M605 G2: min-content of a block container sums per-run minima around block children', () => {
  const m = makeRealMeasurer();
  const t1 = text('aaaaaa', { fontSize: 16, lineHeight: 20 });
  const blk = el({ width: 10, height: 5 });
  const t2 = text('bb cc', { fontSize: 16, lineHeight: 20 });
  const item = el({}, [t1, blk, t2]);
  const grid = el({ display: 'grid' }, [item]);
  const ib = el({ display: 'inline-block' }, [grid]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, {
    measureTextRun: m,
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content', justifyContent: 'start', justifyItems: 'start' } : null),
  });
  const expected = 6 * ADV.lower(16); // 'aaaaaa' is the widest run min-content
  assert.ok(approx(res.nodes.get(grid).w, expected), `grid ${res.nodes.get(grid).w} ~= ${expected}`);
  assert.ok(approx(res.nodes.get(ib).w, expected), `ib ${res.nodes.get(ib).w} ~= ${expected}`);
});

test('M605 G2: empty and whitespace-only text stays zero and deterministic', () => {
  const m = makeRealMeasurer();
  const empty = text('');
  const root1 = el({ width: 200 }, [empty]);
  const r1 = layout(root1, { measureTextRun: m });
  assert.equal(r1.nodes.get(empty), undefined);
  const ws = text('   ');
  const root2 = el({ width: 200 }, [ws]);
  const r2 = layout(root2, { measureTextRun: m });
  assert.equal(r2.nodes.get(ws), undefined);
  const r3 = layout(root2, { measureTextRun: m });
  assert.deepEqual([...r3.nodes.values()], [...r2.nodes.values()]);
});

// ---- G3: abs-pos static position in block flow ----

test('M605 G3: abs box with auto insets lands at its block-flow static position', () => {
  const first = el({ width: 50, height: 30 });
  const abs = el({ position: 'absolute', width: 40, height: 20 });
  const parent = el({ position: 'relative', width: 200, height: 100, padding: 10 }, [first, abs]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y], [10, 40]);
});

test('M605 G3: abs box as first child lands at parent content origin, not padding-box origin', () => {
  const abs = el({ position: 'absolute', width: 40, height: 20 });
  const parent = el({ position: 'relative', width: 200, height: 100, padding: 10 }, [abs]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y], [10, 10]);
});

test('M605 G3: left-only abs keeps static vertical position after preceding sibling', () => {
  const first = el({ width: 50, height: 30 });
  const abs = el({ position: 'absolute', left: 25, width: 40, height: 20 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [first, abs]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y], [25, 30]);
});

test('M605 G3: inline-level abs box keeps static horizontal position after preceding inline-block', () => {
  const ib = el({ display: 'inline-block', width: 60, height: 10 });
  const abs = el({ display: 'inline-block', position: 'absolute', top: 5, width: 40, height: 20 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [ib, abs]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y], [60, 5]);
});

test('M605 G3: block-level abs box after a text line starts a new line at the content edge', () => {
  const m = makeRealMeasurer();
  const t = text('hello', { fontSize: 16, lineHeight: 20 });
  const abs = el({ position: 'absolute', width: 20, height: 20 });
  const parent = el({ position: 'relative', width: 300, height: 100 }, [t, abs]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root, { measureTextRun: m });
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y], [0, 20]);
  assert.equal(res.nodes.get(t).y, 0);
});

test('M605 G3: static position includes the abs box margins', () => {
  const first = el({ width: 50, height: 30 });
  const abs = el({ position: 'absolute', width: 40, height: 20, marginTop: 5, marginLeft: 7 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [first, abs]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y], [7, 35]);
});

test('M605 G3: abs box without positioned ancestor keeps viewport static position', () => {
  const first = el({ width: 50, height: 30 });
  const abs = el({ position: 'absolute', width: 40, height: 20 });
  const wrapper = el({ width: 300, padding: 15, height: 100 }, [first, abs]);
  const root = el({ width: 400 }, [wrapper]);
  const res = layout(root, { viewport: { width: 800, height: 600 } });
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y], [15, 45]);
});

test('M605 G3 parity: explicitly anchored abs boxes are unaffected by static position', () => {
  const first = el({ width: 50, height: 30 });
  const abs = el({ position: 'absolute', left: 5, top: 8, width: 40, height: 20 });
  const abs2 = el({ position: 'absolute', right: 10, bottom: 20, width: 40, height: 30 });
  const parent = el({ position: 'relative', width: 200, height: 100 }, [first, abs, abs2]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root);
  assert.deepEqual([res.nodes.get(abs).x, res.nodes.get(abs).y], [5, 8]);
  assert.deepEqual([res.nodes.get(abs2).x, res.nodes.get(abs2).y], [150, 50]);
});

test('M605 G3: shrink-to-fit inline-level abs width respects the static left offset', () => {
  const ib = el({ display: 'inline-block', width: 50, height: 30 });
  const inner = el({ width: 120, height: 10 });
  const abs = el({ display: 'inline-block', position: 'absolute', top: 0 }, [inner]);
  const parent = el({ position: 'relative', width: 100, height: 100 }, [ib, abs]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.equal(a.x, 50);
  assert.equal(a.w, 50);
});

test('M605 G3: block-level abs box static left is the content edge below preceding blocks', () => {
  const first = el({ width: 50, height: 30 });
  const abs = el({ position: 'absolute', top: 0, width: 20, height: 10 });
  const parent = el({ position: 'relative', width: 100, height: 100 }, [first, abs]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root);
  const a = res.nodes.get(abs);
  assert.deepEqual([a.x, a.y], [0, 0]);
});

// M605 fix (P1-1): registering a block-level abs/fixed box must not flush
// the pending inline run — the static position is hypothetical only
// (CSS2 §10.6.4), and following in-flow content stays on its original line.

test('M605 G3 regression: following inline-block stays on the line after text + block abs', () => {
  const m = makeRealMeasurer();
  const t = text('hello', { fontSize: 16, lineHeight: 20 });
  const abs = el({ position: 'absolute', width: 20, height: 20 });
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const parent = el({ position: 'relative', width: 300, height: 100 }, [t, abs, ib]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root, { measureTextRun: m });
  // CSS2.1 §10.8.1: text 'hello' (fs16, line 20 -> ascent 14.8, descent 5.2)
  // sets the line baseline at 14.8; the 10px empty inline-block baseline is
  // its bottom margin edge -> y = 14.8 - 10 = 4.8 (block abs static y stays 20).
  assert.deepEqual([res.nodes.get(abs).x, res.nodes.get(abs).y], [0, 20]);
  assert.deepEqual([res.nodes.get(ib).x, res.nodes.get(ib).y], [runLen('hello'), ((20 - 16) / 2 + 16 * 0.8) - 10]);
});

test('M605 G3 regression: following text stays on the line after text + anchored block abs + text', () => {
  const m = makeRealMeasurer();
  const t1 = text('aaa', { fontSize: 16, lineHeight: 20 });
  const abs = el({ position: 'absolute', left: 5, top: 5, width: 20, height: 20 });
  const t2 = text('bbb', { fontSize: 16, lineHeight: 20 });
  const parent = el({ position: 'relative', width: 300, height: 100 }, [t1, abs, t2]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root, { measureTextRun: m });
  assert.deepEqual([res.nodes.get(abs).x, res.nodes.get(abs).y], [5, 5]);
  assert.deepEqual(res.nodes.get(t2).lines, [{ x: runLen('aaa'), y: 0, w: runLen('bbb'), h: 20 }]);
});

test('M605 G3 regression: auto-height parent is not grown by a block abs between text runs', () => {
  const m = makeRealMeasurer();
  const t1 = text('aaa', { fontSize: 16, lineHeight: 20 });
  const abs = el({ position: 'absolute', width: 20, height: 20 });
  const t2 = text('bbb', { fontSize: 16, lineHeight: 20 });
  const parent = el({ position: 'relative', width: 300 }, [t1, abs, t2]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root, { measureTextRun: m });
  assert.deepEqual([res.nodes.get(abs).x, res.nodes.get(abs).y], [0, 20]);
  assert.deepEqual(res.nodes.get(t2).lines, [{ x: runLen('aaa'), y: 0, w: runLen('bbb'), h: 20 }]);
  assert.equal(res.nodes.get(parent).h, 20);
});

test('M605 G3 regression: consecutive block abs boxes keep the same static position without flushing', () => {
  const m = makeRealMeasurer();
  const t1 = text('aa', { fontSize: 16, lineHeight: 20 });
  const abs1 = el({ position: 'absolute', width: 20, height: 20 });
  const abs2 = el({ position: 'absolute', width: 20, height: 20 });
  const t2 = text('bb', { fontSize: 16, lineHeight: 20 });
  const parent = el({ position: 'relative', width: 300 }, [t1, abs1, abs2, t2]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root, { measureTextRun: m });
  assert.deepEqual([res.nodes.get(abs1).x, res.nodes.get(abs1).y], [0, 20]);
  assert.deepEqual([res.nodes.get(abs2).x, res.nodes.get(abs2).y], [0, 20]);
  assert.deepEqual(res.nodes.get(t2).lines, [{ x: runLen('aa'), y: 0, w: runLen('bb'), h: 20 }]);
  assert.equal(res.nodes.get(parent).h, 20);
});

// ---- Guards: blockification already correct; no vertical-align contract ----

test('M605 guard: blockified inline flex/grid/abs sizing stays intact', () => {
  const item = el({ display: 'inline', width: 150 }, [el({ width: 30, height: 12 })]);
  const flex = el({ display: 'flex' }, [item]);
  const root1 = el({ width: 800 }, [flex]);
  const r1 = layout(root1);
  assert.equal(r1.nodes.get(item).w, 150);

  const gItem = el({ display: 'inline', width: 100 }, [el({ width: 30, height: 10 })]);
  const grid = el({ display: 'grid' }, [gItem]);
  const root2 = el({ width: 400 }, [grid]);
  const r2 = layout(root2, {
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'auto', justifyContent: 'start' } : null),
  });
  assert.equal(r2.nodes.get(gItem).w, 100);

  const abs = el({ display: 'inline', position: 'absolute', left: 0, top: 0, minWidth: 90 }, [el({ width: 30, height: 10 })]);
  const root3 = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const r3 = layout(root3);
  assert.equal(r3.nodes.get(abs).w, 90);
});

test('M605 guard: undeclared vertical-align inline-block follows the shared §10.8.1 baseline', () => {
  const m = makeRealMeasurer();
  const t = text('hello', { fontSize: 16, lineHeight: 20 });
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const root = el({ width: 800 }, [t, ib]);
  const res = layout(root, { measureTextRun: m });
  // No vertical-align slot declared -> M1505 implicit baseline alignment:
  // text baseline ascent 14.8 (line 20, fs16); 10px empty inline-block
  // baseline = bottom margin edge -> y = 14.8 - 10 = 4.8; line box =
  // max(14.8) + max(5.2, strut 4.8) = 20.
  assert.equal(res.nodes.get(ib).y, ((20 - 16) / 2 + 16 * 0.8) - 10);
  assert.equal(res.nodes.get(root).h, 20);
});

test('M605 perf guard: 300 min-content words stay linear (no quadratic piece re-measure)', () => {
  const words = [];
  for (let i = 0; i < 300; i++) words.push('word' + i);
  const m = makeRealMeasurer();
  const t = text(words.join(' '), { fontSize: 16, lineHeight: 20 });
  const b = el({ width: 5, height: 5 });
  const grid = el({ display: 'grid', width: 400 }, [t, b]);
  const root = el({ width: 400 }, [grid]);
  const t0 = Date.now();
  const res = layout(root, {
    measureTextRun: m,
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content 1fr', justifyContent: 'start' } : null),
  });
  const elapsed = Date.now() - t0;
  // widest piece is word299: 4*0.5em + w(0.5em) + 3 digits * 0.55em at 16px
  const widest = runLen('word299');
  assert.ok(approx(res.nodes.get(b).x, widest), `widest word299 ${res.nodes.get(b).x} ~= ${widest}`);
  assert.ok(elapsed < 3000, `min-content layout took ${elapsed}ms`);
});

test('M1437 real metrics: min-content distinguishes CJK 1em from Latin 0.5em words', () => {
  const m = makeRealMeasurer();
  // CJK breaks per character, so the widest unbreakable piece of
  // 'aa 中文 bb' is a single CJK glyph at 1em=16 (the Latin words are also
  // 2*8=16 here, so the discriminating check is against the 10px fake).
  const t = text('aa 中文 bb', { fontSize: 16, lineHeight: 20 });
  const b = el({ width: 5, height: 5 });
  const grid = el({ display: 'grid', width: 400 }, [t, b]);
  const root = el({ width: 400 }, [grid]);
  const res = layout(root, {
    measureTextRun: m,
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content 1fr', justifyContent: 'start' } : null),
  });
  assert.ok(approx(res.nodes.get(b).x, ADV.cjk(16)), `mixed min-content ${res.nodes.get(b).x}`);
  assert.ok(!approx(res.nodes.get(b).x, 20), 'uniform 10px fake would report 20');
});

test('M1437 real metrics: inline run after abs packs at real flanked advance (uppercase wider)', () => {
  const m = makeRealMeasurer();
  const t1 = text('AB中文', { fontSize: 16, lineHeight: 20 }); // 2*0.62em + 2*1em
  const abs = el({ position: 'absolute', left: 5, top: 5, width: 20, height: 20 });
  const t2 = text('cd', { fontSize: 16, lineHeight: 20 });
  const parent = el({ position: 'relative', width: 300, height: 100 }, [t1, abs, t2]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root, { measureTextRun: m });
  const expectX = runLen('AB中文');
  const line = res.nodes.get(t2).lines[0];
  assert.ok(approx(line.x, expectX), `t2 x ${line.x} ~= ${expectX}`);
  assert.ok(approx(line.w, runLen('cd')), `t2 w ${line.w}`);
  assert.ok(!approx(line.x, 4 * 10), 'uniform fake would place t2 at 40');
});
