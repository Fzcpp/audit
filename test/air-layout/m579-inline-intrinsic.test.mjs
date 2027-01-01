// M579: localized intrinsic-sizing / inline box-property fixes.
// Pins CSS2 §10.3.1 (non-replaced inline ignores width/min/max), §9.4.2
// (vertical margin/padding of non-replaced inline does not affect line-box
// height), CSS Sizing §2 (max-content = widest inline run, not cross-block
// sums) and §5.2 (percentage widths behave as auto in intrinsic sizing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './wasm-default.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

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

function charMeasurer(charWidth = 10, lineHeight = 20) {
  return (input) => ({ width: input.text.length * charWidth, height: lineHeight });
}

test('M579 F2: max-content of mixed block/inline children is the widest run, not the cross-block sum', () => {
  const m = charMeasurer(10, 20);
  const t1 = text('aaaaaa');
  const blk = el({ width: 10, height: 5 });
  const t2 = text('bbbbbb');
  const ib = el({ display: 'inline-block' }, [t1, blk, t2]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, { measureTextRun: m });
  assert.equal(res.nodes.get(ib).w, 60);
  assert.equal(res.nodes.get(ib).h, 45);
});

test('M579 F2: inline-block siblings separated by a block child do not sum in shrink-to-fit', () => {
  const a = el({ display: 'inline-block', width: 60, height: 10 });
  const blk = el({ width: 10, height: 5 });
  const b = el({ display: 'inline-block', width: 70, height: 10 });
  const ib = el({ display: 'inline-block' }, [a, blk, b]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 70);
});

test('M579 F2: min-content grid track uses per-run semantics', () => {
  const m = charMeasurer(10, 20);
  const t1 = text('aaaaaa');
  const blk = el({ width: 10, height: 5 });
  const t2 = text('bbbbbb');
  const item = el({}, [t1, blk, t2]);
  const grid = el({ display: 'grid' }, [item]);
  const ib = el({ display: 'inline-block' }, [grid]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, {
    measureTextRun: m,
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content' } : null),
  });
  assert.equal(res.nodes.get(grid).w, 60);
  assert.equal(res.nodes.get(ib).w, 60);
});

test('M579 F3: percentage width behaves as auto inside shrink-to-fit intrinsic sizing', () => {
  const m = charMeasurer(10, 20);
  const t = text('aaaaaaaaaa');
  const blk = el({ width: '50%', height: 10 }, [t]);
  const ib = el({ display: 'inline-block' }, [blk]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root, { measureTextRun: m });
  assert.equal(res.nodes.get(ib).w, 100);
  assert.equal(res.nodes.get(blk).w, 50);
});

test('M579 F3 parity: percentage width still resolves against a definite containing block at placement', () => {
  const blk = el({ width: '50%', height: 10 });
  const root = el({ width: 800 }, [blk]);
  const res = layout(root);
  assert.equal(res.nodes.get(blk).w, 400);

  const inner = el({ width: 10, height: 12 });
  const ib = el({ display: 'inline-block', width: '25%', height: 20 }, [inner]);
  const root2 = el({ width: 800 }, [ib]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(ib).w, 200);
});

test('M579 F4: inline vertical margins do not push only the inline box within a text run', () => {
  const m = charMeasurer(10, 20);
  const t1 = text('A');
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', marginTop: 30 }, [inner]);
  const t2 = text('B');
  const root = el({ width: 800 }, [t1, span, t2]);
  const res = layout(root, { measureTextRun: m });
  // Explicit line-height 19.2px owns the line box (M739 f1a8cf47 / M852 a6eabe79):
  // (19.2 - 16) / 2 + 0.8 * 16 = 14.4 ascent, 4.8 descent; the 30px margin-top on
  // a non-replaced inline is ignored (CSS 2.1 §9.4.2/§10.8.1), so the line stays 19.2.
  assert.ok(Math.abs(res.nodes.get(root).h - 19.2) <= 1e-4, `root line box 19.2, got ${res.nodes.get(root).h}`);
  assert.equal(res.nodes.get(span).y, 0);
});

test('M579 F4 parity: inline horizontal margins still apply', () => {
  const inner = el({ width: 50, height: 12 });
  const span = el({ display: 'inline', marginLeft: 7, marginRight: 3 }, [inner]);
  const ib = el({ display: 'inline-block' }, [span]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).w, 60);
  assert.equal(res.nodes.get(span).x, 7);
});

test('M579 guards: percentage heights against indefinite containers stay auto; definite chains resolve', () => {
  const inner = el({ width: 30, height: 12 });
  const ib = el({ display: 'inline-block', width: 60, height: '50%' }, [inner]);
  const root = el({ width: 800 }, [ib]);
  const res = layout(root);
  assert.equal(res.nodes.get(ib).h, 12);

  const inner2 = el({ width: 30, height: 12 });
  const ib2 = el({ display: 'inline-block', width: 60, height: '50%' }, [inner2]);
  const mid = el({ height: '50%' }, [ib2]);
  const root2 = el({ width: 800, height: 200 }, [mid]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(mid).h, 100);
  assert.equal(res2.nodes.get(ib2).h, 50);
});

test('M579 guards: flex/grid gaps and percentage min-height-indefinite behave per spec', () => {
  const a = el({ width: 60, height: 10 });
  const b = el({ width: 60, height: 10 });
  const c = el({ width: 60, height: 10 });
  const flex = el({ display: 'flex', flexWrap: 'wrap', width: 150, gapX: 10, gapY: 5 }, [a, b, c]);
  const root = el({ width: 800 }, [flex]);
  const res = layout(root);
  assert.equal(res.nodes.get(flex).h, 25);
  assert.equal(res.nodes.get(b).x, 70);
  assert.equal(res.nodes.get(c).y, 15);

  const inner = el({ width: 30, height: 12 });
  const item = el({ width: 40, minHeight: '50%' }, [inner]);
  const col = el({ display: 'flex', flexDirection: 'column' }, [item]);
  const root2 = el({ width: 800 }, [col]);
  const res2 = layout(root2);
  assert.equal(res2.nodes.get(item).h, 12);
});

test('M579 perf guard: 1200-item flex items stay linear (no quadratic intrinsic blowup)', () => {
  const items = [];
  for (let i = 0; i < 1200; i++) items.push(el({ width: 5, height: 5 }));
  const flex = el({ display: 'flex', width: 800 }, items);
  const root = el({ width: 800 }, [flex]);
  const t0 = Date.now();
  const res = layout(root);
  const elapsed = Date.now() - t0;
  assert.equal(res.nodes.get(items[0]).x, 0);
  assert.ok(elapsed < 3000, `flex layout took ${elapsed}ms`);
});

test('M579 perf guard: 400-item min-content grid intrinsic evaluation stays linear', () => {
  const items = [];
  for (let i = 0; i < 400; i++) items.push(el({ width: 5, height: 5 }));
  const grid = el({ display: 'grid' }, items);
  const ib = el({ display: 'inline-block' }, [grid]);
  const root = el({ width: 800 }, [ib]);
  const t0 = Date.now();
  const res = layout(root, {
    getGridStyle: (n) => (n === grid ? { gridTemplateColumns: 'min-content' } : null),
  });
  const elapsed = Date.now() - t0;
  assert.equal(res.nodes.get(grid).w, 5);
  assert.ok(elapsed < 3000, `grid intrinsic took ${elapsed}ms`);
});

// M579 round 2 regressions: blockified flex/grid/abs items keep width/min/max
// in intrinsic contributions (CSS2 §10.3.7 / Grid §12.4.1), and vertical
// padding/border on non-replaced inlines is visual overflow only (§9.4.2).

test('M579 R2: abspos display:inline is blockified for min-width', () => {
  const inner = el({ width: 30, height: 10 });
  const abs = el({ display: 'inline', position: 'absolute', left: 0, top: 20, minWidth: 90 }, [inner]);
  const root = el({ position: 'relative', width: 200, height: 100 }, [abs]);
  const res = layout(root);
  assert.equal(res.nodes.get(abs).w, 90);
  assert.equal(res.nodes.get(abs).y, 20);
});

test('M579 R2: wrapped line after inline borderTop does not overlap preceding line', () => {
  const m = charMeasurer(10, 20);
  const tB = text('B');
  const tAA = text('AA');
  const span = el({ display: 'inline', borderTop: 20 }, [tAA]);
  const tC = text('C');
  const root = el({ width: 25 }, [tB, span, tC]);
  const res = layout(root, { measureTextRun: m });
  const sb = res.nodes.get(span);
  // Explicit line-height 19.2px owns each line box (M739 f1a8cf47 / M852 a6eabe79):
  // line 1 = text B (19.2), line 2 = wrapped span (19.2), line 3 = text C (19.2).
  // The non-replaced inline's borderTop 20 is visual overflow only (CSS 2.1 §9.4.2),
  // so the span box starts at line 2 top 19.2 and is 19.2 tall; C starts at 38.4.
  assert.ok(Math.abs(sb.y - 19.2) <= 1e-4, `span y 19.2, got ${sb.y}`);
  assert.ok(Math.abs(sb.h - 19.2) <= 1e-4, `span h 19.2, got ${sb.h}`);
  assert.ok(Math.abs(sb.contentY - 19.2) <= 1e-4, `span contentY 19.2, got ${sb.contentY}`);
  assert.ok(Math.abs(sb.contentH - 19.2) <= 1e-4, `span contentH 19.2, got ${sb.contentH}`);
  assert.ok(Math.abs(res.nodes.get(tAA).y - 19.2) <= 1e-4, `tAA y 19.2, got ${res.nodes.get(tAA).y}`);
  assert.ok(Math.abs(res.nodes.get(tC).y - 38.4) <= 1e-4, `tC y 38.4, got ${res.nodes.get(tC).y}`);
  assert.ok(Math.abs(res.nodes.get(root).h - 57.6) <= 1e-4, `root h 57.6, got ${res.nodes.get(root).h}`);
});
