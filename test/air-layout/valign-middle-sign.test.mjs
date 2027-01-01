// M535: vertical-align:middle offset sign. The kernel settles the middle
// offset relative to the shared baseline: `shared_ascent - x_height / 2 -
// outer / 2` (M557 Chrome evidence: the previous `+ x_height / 2` pushed the
// box down by a full x-height and inflated the line box). The M658 explicit
// baseline contract (item bottom on the line baseline) stays unchanged.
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
  assert.equal(res.nodes.get(ib).y, 10, 'item bottom aligns with the line baseline at 20');
  assert.equal(res.nodes.get(root).h, 20, 'baseline line box stays 20 tall');
});

test('M535: undeclared vertical-align keeps top-aligned geometry', () => {
  const { ib, t, root, res } = lineWithIb(undefined);
  assert.equal(res.nodes.get(ib).y, 0);
  assert.equal(res.nodes.get(t).y, 0);
  assert.equal(res.nodes.get(root).h, 20);
});
