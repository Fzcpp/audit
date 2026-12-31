import test from 'node:test';
import assert from 'node:assert/strict';
import './wasm-default.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';

const defaultEngine = createRustLayout();
const f32Scratch = new Float32Array(1);
const u32Scratch = new Uint32Array(f32Scratch.buffer);
function f32Bits(value) {
  f32Scratch[0] = value;
  return u32Scratch[0] >>> 0;
}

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
  const record = encodeStyleRecordV2(fields);
  if (spec.letterSpacing !== undefined) record[STYLE_V2_PAINT_WORD.LETTER_SPACING] = f32Bits(spec.letterSpacing);
  return record;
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

function htmlEl(children = [], style = {}) {
  const n = el(style, children);
  n.tagName = 'HTML';
  return n;
}
function bodyEl(children = [], style = {}) {
  const n = el(style, children);
  n.tagName = 'BODY';
  return n;
}
function rect(res, node) {
  const b = res.nodes.get(node);
  return b ? [b.x, b.y, b.w, b.h] : null;
}

test('M710: non-html root keeps indefinite percentage basis (auto), deeper % stays auto', () => {
  const inner = el({ height: 30 });
  const c = el({ height: '50%' }, [inner]);
  const root = el({ width: 200 }, [c]);
  const res = layout(root, { viewport: { width: 800, height: 600 } });
  assert.equal(res.nodes.get(c).h, 30);
  assert.equal(res.nodes.get(root).h, 30);
});

test('M710: html with explicit height still wins over the ICB fallback', () => {
  const body = bodyEl([el({ height: 10 })], { height: '50%' });
  const html = htmlEl([body], { height: 400 });
  const res = layout(html, { viewport: { width: 800, height: 900 } });
  assert.equal(res.nodes.get(html).h, 400);
  assert.equal(res.nodes.get(body).h, 200);
});

test('M710: trailing letter-spacing trim applies only when the host folds it', () => {
  const FS = { fontSize: 20, lineHeight: 24, letterSpacing: -5 };
  // charMeasurer ignores letterSpacing entirely, so widths must stay untouched.
  const measureTextRun = charMeasurer(10, 20);
  const t = text('AB', FS);
  const root = el({ width: 100 }, [t]);
  const res = layout(root, { measureTextRun });
  assert.equal(res.nodes.get(t).w, 20, 'host ignoring letterSpacing must not be trimmed');
});
