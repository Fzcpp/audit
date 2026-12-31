import assert from 'node:assert/strict';
import { test } from 'node:test';
import './wasm-default.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

const defaultEngine = createRustLayout();

const LEN_KEYS = ['width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight', 'left', 'top', 'right', 'bottom'];
const NUMBER_KEYS = ['fontSize', 'opacity', 'flexGrow', 'flexShrink', 'marginTop', 'marginLeft', 'marginRight', 'marginBottom', 'paddingTop', 'paddingLeft', 'paddingRight', 'paddingBottom', 'borderTopWidth', 'borderLeftWidth', 'borderRightWidth', 'borderBottomWidth'];
const ENUM_KEYS = ['display', 'position', 'boxSizing', 'overflow', 'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace', 'verticalAlign'];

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
  const fields = {};
  for (const key of LEN_KEYS) {
    if (spec[key] !== undefined) fields[key] = lengthValue(spec[key]);
  }
  for (const key of NUMBER_KEYS) {
    if (spec[key] !== undefined) fields[key] = spec[key];
  }
  for (const key of ENUM_KEYS) {
    if (spec[key] !== undefined) fields[key] = spec[key];
  }
  if (spec.lineHeight !== undefined) fields.lineHeight = typeof spec.lineHeight === 'number' ? `${spec.lineHeight}px` : spec.lineHeight;
  return encodeStyleRecordV2(fields);
}

function el(styleSpec, children = []) {
  return { tag: 'DIV', nodeType: 1, children, childNodes: children, record: makeStyle(styleSpec || {}) };
}

function text(value, styleSpec = {}) {
  return { type: 'text', nodeType: 3, text: value, textContent: value, record: makeStyle(styleSpec), children: [], childNodes: [] };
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

function lineWidths(value, width, styleSpec) {
  const t = text(value, styleSpec || {});
  const root = el({ width }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb, `layout box for ${JSON.stringify(value)}`);
  return tb.lines.map((l) => l.w);
}

// M1051: a prohibit-line-start glyph (。 ， 、 ： 。 etc.) must not begin a
// line. When greedy packing would strand it at a line start, the preceding
// glyph travels with it to the next line (no hanging, no orphan).
test('kinsoku: fits exactly — no carry when the punctuation fits on the line', () => {
  // 'ABCDE。FG' @60: 。 fits on line 1 ([60][20]); carry must not fire.
  assert.deepEqual(lineWidths('ABCDE。FG', 60), [60, 20]);
  // 'ABCD。EF' @50: 。 is the 5th glyph and fits exactly.
  assert.deepEqual(lineWidths('ABCD。EF', 50), [50, 20]);
});
