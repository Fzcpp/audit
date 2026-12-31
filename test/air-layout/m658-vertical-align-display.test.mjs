// M658: inline-block baseline / vertical-align alignment, table display
// stub behavior, and float/clear basics.
// Localized fix: opt-in vertical-align channel (80-word StyleRecord has no
// slot) applied per line in block-flow inline runs; undeclared keeps the
// pre-M658 top-aligned geometry byte-identical while an explicitly declared
// baseline aligns the item bottom with the line baseline; DISPLAY values outside
// the known enum normalize to BLOCK, and M709 table-* enum values (9..18) also
// degrade to BLOCK until the layoutTable mission.
// Table layout and float/clear have no contract slots and stay documented
// stubs (see audit/out/m658-air-layout/report.md).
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
    if (spec[key] !== undefined && (key !== 'display' || typeof spec[key] === 'string')) fields[key] = spec[key];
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

test('M658: undeclared vertical-align keeps top-aligned geometry (baseline default)', () => {
  const { t, ib, root, res } = lineWithIb(undefined);
  assert.equal(res.nodes.get(ib).y, 0);
  assert.equal(res.nodes.get(t).y, 0);
  assert.equal(res.nodes.get(root).h, 20);
});

test('M658: explicit baseline aligns the item bottom with the line baseline', () => {
  const { ib, res } = lineWithIb('baseline');
  // line baseline = tallest text bottom = 20; box height 10 → y = 20 - 10 = 10
  assert.equal(res.nodes.get(ib).y, 10);
});

test('M658: explicit baseline with top-only text sibling keeps the text at y 0', () => {
  const { t, res } = lineWithIb('baseline');
  assert.equal(res.nodes.get(t).y, 0);
});

test('M658: explicit baseline before the text still aligns to the text bottom', () => {
  const m = charMeasurer(10, 20);
  const ib = el({ display: 'inline-block', width: 30, height: 10 });
  const t = text('hi');
  const root = el({ width: 800 }, [ib, t]);
  const res = layout(root, {
    measureTextRun: m,
    getVerticalAlign: (n) => (n === ib ? 'baseline' : undefined),
  });
  assert.equal(res.nodes.get(ib).y, 10);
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
  assert.equal(r1.nodes.get(viaNode).y, 10);

  const viaStyle = el({ display: 'inline-block', width: 30, height: 10 }, [], { style: { verticalAlign: 'baseline' } });
  const r2 = layout(el({ width: 800 }, [text('hi'), viaStyle]), { measureTextRun: charMeasurer(10, 20) });
  assert.equal(r2.nodes.get(viaStyle).y, 10);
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
  // line 1: text 20 tall + box at baseline → y = 20 - 10 = 10; line 2 starts
  // at y = 20 with the same relative offset → y = 20 + (20 - 10) = 30
  assert.equal(res.nodes.get(ib1).y, 10);
  assert.equal(res.nodes.get(ib2).y, 30);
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
  assert.equal(res.nodes.get(ib).y, 10);
});

test('M658: vertical-align text-top aligns to the tallest text top', () => {
  const { ib, res } = lineWithIb('text-top');
  assert.equal(res.nodes.get(ib).y, 0);
});

test('M658: vertical-align text-bottom aligns to the tallest text bottom', () => {
  const { ib, res } = lineWithIb('text-bottom');
  assert.equal(res.nodes.get(ib).y, 10);
});

test('M658: unknown / keyword vertical-align values keep the legacy baseline fallback', () => {
  // Declared strings outside the keyword set and outside the numeric AIRS
  // field 20 grammar align like 'baseline' (y = 10); non-string hook results
  // (42, null) count as undeclared and keep y = 0. Numeric length/percentage
  // declarations now ride the kernel vertical-align side slot (CSS raise).
  for (const va of ['super', 'sub', 'garbage']) {
    const { ib, res } = lineWithIb(va);
    assert.equal(res.nodes.get(ib).y, 10, String(va));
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
  assert.equal(res.nodes.get(inner).y, 10);
  assert.equal(res.nodes.get(outer).h, 20);
});

test('M658: unknown display value normalizes to block-level flow', () => {
  const cell = el({ display: 99, width: 100, height: 10 });
  const after = el({ width: 50, height: 5 });
  const root = el({ width: 800 }, [cell, after]);
  const res = layout(root);
  assert.equal(res.nodes.get(cell).w, 100);
  assert.equal(res.nodes.get(cell).h, 10);
  // block-level: the following sibling starts below, not beside
  assert.equal(res.nodes.get(after).y, 10);
});

test('M658: negative and fractional unknown display values also normalize to block', () => {
  for (const d of [-1, 1.5, 12345]) {
    const cell = el({ display: d, width: 100, height: 10 });
    const after = el({ width: 50, height: 5 });
    const root = el({ width: 800 }, [cell, after]);
    const res = layout(root);
    assert.equal(res.nodes.get(after).y, 10, String(d));
  }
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
