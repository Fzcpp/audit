// M535: vertical-align:middle offset sign. The kernel settles the middle
// offset relative to the shared baseline: `shared_ascent - x_height / 2 -
// outer / 2` (M557 Chrome evidence: the previous `+ x_height / 2` pushed the
// box down by a full x-height and inflated the line box). The M658 explicit
// baseline contract (hook baseline maps to ABI bottom, item bottom at the line
// box bottom) stays unchanged by the middle sign fix.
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
  if (spec.lineHeight !== undefined) fields.lineHeight = typeof spec.lineHeight === 'number' ? `${spec.lineHeight}px` : spec.lineHeight;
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

test('M535: vertical-align:middle centers the inline-block near the line midline', () => {
  const { ib, root, res } = lineWithIb('middle');
  const lineHeight = res.nodes.get(root).h;
  const box = res.nodes.get(ib);
  const center = box.y + box.h / 2;
  const midline = lineHeight / 2;
  // Old `+ x_height / 2` offset pushed the center one full x-height below the
  // midline (center ~20 on a 20px line). The corrected sign lands within half
  // an x-height (x-height = 0.5em = 8px for the 16px default font).
  assert.ok(
    Math.abs(center - midline) <= 2,
    `middle center ${center} must sit near line midline ${midline} (box y=${box.y}, h=${box.h})`,
  );
  assert.ok(box.y < 10, `middle box y ${box.y} must not sit at/below the baseline-aligned y 10`);
});

test('M535: vertical-align:baseline contract is unaffected by the middle sign fix', () => {
  const { ib, root, res } = lineWithIb('baseline');
  // Explicit line-height 19.2px owns the line box (M739 f1a8cf47 / M852 a6eabe79);
  // the explicit baseline maps to the ABI bottom keyword (applyVerticalAlign),
  // so the 10px box sits at 19.2 - 10 = 9.2.
  assert.ok(Math.abs(res.nodes.get(ib).y - 9.2) <= 1e-4, `item bottom at line box bottom 19.2 -> y 9.2, got ${res.nodes.get(ib).y}`);
  assert.ok(Math.abs(res.nodes.get(root).h - 19.2) <= 1e-4, `baseline line box stays 19.2 tall, got ${res.nodes.get(root).h}`);
});

test('M535: undeclared vertical-align keeps top-aligned geometry', () => {
  const { ib, t, root, res } = lineWithIb(undefined);
  assert.equal(res.nodes.get(ib).y, 0);
  assert.equal(res.nodes.get(t).y, 0);
  assert.ok(Math.abs(res.nodes.get(root).h - 19.2) <= 1e-4, `explicit line-height line box 19.2, got ${res.nodes.get(root).h}`);
});
