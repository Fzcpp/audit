// M658: inline-block baseline / vertical-align alignment, table display
// stub behavior, and float/clear basics.
// Localized fix: opt-in vertical-align channel applied per line in block-flow
// inline runs; undeclared keeps legacy top-aligned geometry on the staged v2
// path (rust-layout.mjs maps word85 0 to top; hook baseline maps to ABI bottom
// via applyVerticalAlign), which on this fixture's explicit line-height: 19.2px
// line box places the 10px box at y = 19.2 - 10 = 9.2. DISPLAY values are
// v2 enum strings validated by encodeStyleRecordV2 (unknown values are rejected
// at encode time); table-* display values degrade to BLOCK until the layoutTable
// mission.
// Table layout and float/clear have no contract slots and stay documented
// stubs (see audit/out/m658-air-layout/report.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './wasm-default.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const defaultEngine = createRustLayout();

const EPS = 1e-4;
function close(actual, expected, msg) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= EPS,
    `${msg}: expected ${expected} (+/-${EPS}), got ${actual}`,
  );
}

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

function el(styleSpec, children = [], extra = {}) {
  return Object.assign({ tag: 'DIV', nodeType: 1, children, childNodes: children, record: makeStyle(styleSpec || {}) }, extra);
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

function lineWithIb(va) {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const root = el({ width: 800 }, [t, ib]);
  const opts = { measureTextRun: m };
  if (va !== undefined) opts.getVerticalAlign = (n) => (n === ib ? va : undefined);
  const res = layout(root, opts);
  return { t, ib, root, res };
}

test('M658: undeclared vertical-align keeps legacy top-aligned geometry', () => {
  // CSS initial vertical-align is baseline, but the staged v2 path normalizes
  // word85 == 0 to top (rust-layout.mjs rows loop, historical default; same as
  // inline-text-baseline.test.mjs). The line box is the explicit container
  // line-height 19.2px (M739 f1a8cf47 / M852 a6eabe79), not the 20px stub measure.
  const { t, ib, root, res } = lineWithIb(undefined);
  assert.equal(res.nodes.get(ib).y, 0);
  assert.equal(res.nodes.get(t).y, 0);
  close(res.nodes.get(root).h, 19.2, 'root line box');
});

test('M658: explicit baseline aligns the item bottom with the line box bottom (hook baseline -> ABI bottom)', () => {
  const { ib, res } = lineWithIb('baseline');
  // Explicit line-height 19.2px owns the line box (M739 f1a8cf47 / M852 a6eabe79):
  // strut half-leading (19.2 - 16) / 2 = 1.6 -> ascent 1.6 + 0.8 * 16 = 14.4,
  // descent 4.8. The hook baseline maps to the ABI bottom keyword
  // (applyVerticalAlign), so box y = 19.2 - 10 = 9.2 (was 10 when the 20px stub
  // measure owned the line box).
  close(res.nodes.get(ib).y, 9.2, 'baseline box bottom on 19.2 line bottom');
});

test('M658: explicit baseline with top-only text sibling keeps the text at y 0', () => {
  const { t, res } = lineWithIb('baseline');
  assert.equal(res.nodes.get(t).y, 0);
});

test('M658: explicit baseline before the text still aligns to the line box bottom', () => {
  const m = charMeasurer(10, 20);
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const t = text('hi');
  const root = el({ width: 800 }, [ib, t]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === ib ? 'baseline' : undefined),
  });
  // Same 19.2px line box: bottom placement 19.2 - 10 = 9.2.
  close(res.nodes.get(ib).y, 9.2, 'baseline before text');
  assert.equal(res.nodes.get(t).y, 0);
});

test('M658: explicit baseline without any text falls back to first-item bottom', () => {
  const tall = el({ display: 'inline-block', width: 30, height: 50 });
  const short = el({ display: 'inline-block', width: 30, height: 10 });
  const root = el({ width: 800 }, [tall, short]);
  const res = layout(root, {
    getVerticalAlign: (n) => (n === short ? 'baseline' : undefined),
  });
  // no text item: baseline = first-item bottom (50) → short y = 50 - 10 = 40
  assert.equal(res.nodes.get(short).y, 40);
  assert.equal(res.nodes.get(tall).y, 0);
});

test('M658: explicit baseline via node and style string fields aligns like the hook', () => {
  const m = charMeasurer(10, 20);
  const t = text('hi');
  const viaNode = el({ display: 'inline-block', width: 30, height: 10 }, [], { verticalAlign: 'baseline' });
  const r1 = layout(el({ width: 800 }, [t, viaNode]), { measureTextRun: m });
  close(r1.nodes.get(viaNode).y, 9.2, 'via node verticalAlign');

  const viaStyle = el({ display: 'inline-block', width: 30, height: 10 }, [], { style: { verticalAlign: 'baseline' } });
  const r2 = layout(el({ width: 800 }, [text('hi'), viaStyle]), { measureTextRun: charMeasurer(10, 20) });
  close(r2.nodes.get(viaStyle).y, 9.2, 'via style.verticalAlign');
});

test('M658: explicit baseline settles per wrapped line', () => {
  const m = charMeasurer(10, 20);
  const t1 = text('hi');
  const ib1 = el({ display: 'inline-block', width: 10, height: 10 });
  const t2 = text('hi');
  const ib2 = el({ display: 'inline-block', width: 10, height: 10 });
  const root = el({ width: 40 }, [t1, ib1, t2, ib2]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === ib1 || n === ib2 ? 'baseline' : undefined),
  });
  // Each wrapped line is 19.2px tall; per-line bottom offset is 19.2 - 10 = 9.2,
  // so line 2 starts at 19.2 and ib2 y = 19.2 + 9.2 = 28.4.
  close(res.nodes.get(ib1).y, 9.2, 'line 1 wrapped baseline');
  close(res.nodes.get(ib2).y, 28.4, 'line 2 wrapped baseline');
});

test('M658: explicit baseline on a text item raises it to the tallest text bottom', () => {
  const m = charMeasurer(10, 20);
  const tall = el({ display: 'inline-block', width: 30, height: 50 });
  const t = text('hi');
  const root = el({ width: 800 }, [tall, t]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === t ? 'baseline' : undefined),
  });
  // only text item on the line: baseline = its own bottom → zero offset
  assert.equal(res.nodes.get(t).y, 0);
  assert.equal(res.nodes.get(tall).y, 0);
  assert.equal(res.nodes.get(root).h, 50);
});

test('M658: vertical-align top aligns to the line top', () => {
  const { ib, res } = lineWithIb('top');
  assert.equal(res.nodes.get(ib).y, 0);
});

test('M658: vertical-align bottom aligns to the line bottom', () => {
  const { ib, res } = lineWithIb('bottom');
  // line box bottom 19.2 - box height 10 = 9.2
  close(res.nodes.get(ib).y, 9.2, 'bottom aligned box');
});

test('M658: vertical-align text-top aligns to the tallest text top', () => {
  const { ib, res } = lineWithIb('text-top');
  assert.equal(res.nodes.get(ib).y, 0);
});

test('M658: vertical-align text-bottom aligns to the tallest text bottom', () => {
  const { ib, res } = lineWithIb('text-bottom');
  // text_bottom_offset = tallest text outer = 14.4 + 4.8 = 19.2 -> 19.2 - 10 = 9.2
  close(res.nodes.get(ib).y, 9.2, 'text-bottom aligned box');
});

test('M658: unknown / keyword vertical-align values keep the legacy baseline fallback', () => {
  // Declared strings outside the keyword set and outside the numeric AIRS
  // field 20 grammar align like legacy 'baseline', which maps to ABI bottom:
  // y = 19.2 - 10 = 9.2 on the 19.2px explicit line box. Non-string hook results
  // (42, null) count as undeclared and keep legacy top y = 0. Numeric
  // length/percentage declarations ride the kernel vertical-align side slot (CSS raise).
  for (const va of ['super', 'sub', 'garbage']) {
    const { ib, res } = lineWithIb(va);
    close(res.nodes.get(ib).y, 9.2, String(va));
  }
  for (const va of [42, null]) {
    const { ib, res } = lineWithIb(va);
    assert.equal(res.nodes.get(ib).y, 0, String(va));
  }
});

test('M658: nested inline container resolves inner alignment recursively', () => {
  const m = charMeasurer(10, 20);
  const inner = el({ display: 'inline-block', width: 20, height: 10 });
  const it = text('x');
  const outer = el({ display: 'inline' }, [it, inner]);
  const root = el({ width: 800 }, [outer]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === inner ? 'bottom' : undefined),
  });
  // 19.2px explicit line box (M739 f1a8cf47 / M852 a6eabe79); hook bottom
  // places the inner 10px box at 19.2 - 10 = 9.2 and the outer inline box is 19.2 tall.
  close(res.nodes.get(inner).y, 9.2, 'nested inner bottom');
  close(res.nodes.get(outer).h, 19.2, 'nested outer inline box');
});

test('M658: float/clear string fields are currently ignored (documented stub)', () => {
  const floated = el({ width: 100, height: 10 }, [], { style: { float: 'left' } });
  const after = el({ width: 50, height: 5 });
  const root = el({ width: 800 }, [floated, after]);
  const res = layout(root);
  // no float slot in StyleRecord: box stays in normal block flow
  assert.equal(res.nodes.get(floated).x, 0);
  assert.equal(res.nodes.get(after).y, 10);
});
