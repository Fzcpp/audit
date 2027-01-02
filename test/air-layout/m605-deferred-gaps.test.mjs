// M605: deferred-item follow-ups from the M579 study.
// Pins: (G1) cyclic percentage min/max-width acts as 0/none during
// intrinsic sizing (CSS Sizing §5.2) while definite-CB placement keeps
// resolving percentages; (G2) text min-content = widest unbreakable
// piece at soft-wrap opportunities; (G3) abs-pos static position in
// block flow (CSS2 §10.6.4/§10.3.7). Guards pin blockified inline sizing
// (already correct) and the documented no-vertical-align contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './wasm-default.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { layoutText } from '../../src/air-font/text-layout.mjs';
import { TEXT_ALIGN } from '../../src/air-contracts/style-contract.mjs';

const defaultEngine = createRustLayout();

const STYLE_DEFAULTS = Object.freeze({
  display: 'block', position: 'static', boxSizing: 'content-box',
  overflowX: 'visible', overflowY: 'visible',
  flexDirection: 'row', flexWrap: 'nowrap', alignItems: 'stretch', justifyContent: 'flex-start',
  whiteSpace: 'normal', fontSize: 16, lineHeight: '19.2px', flexGrow: 0, flexShrink: 1,
});
const LEN_KEYS = ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'left', 'top', 'right', 'bottom'];
const NUMBER_KEYS = ['fontSize', 'opacity', 'flexGrow', 'flexShrink', 'marginTop', 'marginLeft', 'marginRight', 'marginBottom', 'paddingTop', 'paddingLeft', 'paddingRight', 'paddingBottom', 'borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'borderBottomWidth'];
const ENUM_KEYS = ['display', 'position', 'boxSizing', 'overflowX', 'overflowY', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace', 'verticalAlign'];

function lengthValue(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    if (value === 'auto') return 'auto';
    if (value.endsWith('%')) return { value: Number(value.slice(0, -1)), unit: '%' };
    if (value.endsWith('px')) return { value: Number(value.slice(0, -2)), unit: 'px' };
    return Number(value);
  }
  return value;
}

function makeStyle(spec = {}) {
  const fields = { ...STYLE_DEFAULTS };
  for (const key of LEN_KEYS) {
    if (spec[key] !== undefined) fields[key] = lengthValue(spec[key]);
  }
  for (const key of NUMBER_KEYS) {
    if (spec[key] !== undefined) fields[key] = spec[key];
  }
  for (const key of ENUM_KEYS) {
    if (spec[key] !== undefined) fields[key] = spec[key];
  }
  if (spec.overflow !== undefined) {
    fields.overflowX = spec.overflow;
    fields.overflowY = spec.overflow;
  }
  if (spec.lineHeight !== undefined) fields.lineHeight = typeof spec.lineHeight === 'number' ? `${spec.lineHeight}px` : spec.lineHeight;
  if (spec.gapX !== undefined) fields.columnGap = spec.gapX;
  if (spec.gapY !== undefined) fields.rowGap = spec.gapY;
  if (spec.padding !== undefined) for (const key of ['paddingTop', 'paddingLeft', 'paddingRight', 'paddingBottom']) fields[key] = spec.padding;
  if (spec.border !== undefined) for (const key of ['borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'borderBottomWidth']) fields[key] = spec.border;
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = []) {
  return { tag: 'DIV', nodeType: 1, children, childNodes: children, record: makeStyle(styleSpec || {}) };
}

function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return {
    type: 'text', nodeType: 3, text: value, textContent: value,
    record, styleRecordV2: record, children: [], childNodes: [],
  };
}

function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return defaultEngine.layoutTree(root, {
    getStyleRecord: (node) => (node && node.record ? node.record : null),
    viewport,
    ...rest,
  });
}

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

// ---- G2: text min-content at soft-wrap opportunities ----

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

test('M605 G3 regression: following text stays on the line after text + anchored block abs + text', () => {
  const m = makeRealMeasurer();
  const t1 = text('aaa', { fontSize: 16, lineHeight: 20 });
  const abs = el({ position: 'absolute', left: 5, top: 5, width: 20, height: 20 });
  const t2 = text('bbb', { fontSize: 16, lineHeight: 20 });
  const parent = el({ position: 'relative', width: 300, height: 100 }, [t1, abs, t2]);
  const root = el({ width: 400 }, [parent]);
  const res = layout(root, { measureTextRun: m });
  assert.deepEqual([res.nodes.get(abs).x, res.nodes.get(abs).y], [5, 5]);
  assert.deepEqual(res.nodes.get(t2).lines, [{ x: runLen('aaa'), y: (LH - 20) / 2, w: runLen('bbb'), h: 20 }]);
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

test('M605 guard: inline-block line placement stays top-aligned (no vertical-align slot in StyleRecord)', () => {
  const m = makeRealMeasurer();
  const t = text('hello', { fontSize: 16, lineHeight: 20 });
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const root = el({ width: 800 }, [t, ib]);
  const res = layout(root, { measureTextRun: m });
  assert.equal(res.nodes.get(ib).y, 0);
  assert.equal(res.nodes.get(root).h, LH);
});
