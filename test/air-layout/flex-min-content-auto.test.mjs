import test from 'node:test';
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

// M1234: CSS Flexible Box Layout §4.5 automatic minimum size for flex row
// items. When min-width is unset/authored `auto`, the shrink floor is the
// item's min-content border-box size (unless overflow-x is non-visible,
// where the automatic minimum is 0). Authored min-width values (including
// `0`) keep their exact floor. charMeasurer(10) makes every glyph 10px, so
// a nowrap label's min-content equals its measured width.

function button(label, spec = {}) {
  return el(
    { display: 'inline-flex', padding: 10, border: 1, whiteSpace: 'nowrap', ...spec },
    [text(label, { whiteSpace: 'nowrap' })],
  );
}

const run = (root) => layout(root, { measureTextRun: charMeasurer(10, 20) });

test('min-width:auto (unset) row items never shrink below min-content border width', () => {
  // Min-content border widths: 9*10+22=112, 5*10+22=72, 7*10+22=92 (sum 276).
  const a = button('BUTTONONE');
  const b = button('PAUSE');
  const c = button('GOODBYE', { minWidth: 'auto' });
  const root = el({ display: 'flex', width: 200 }, [a, b, c]);
  const res = run(root);
  assert.equal(res.nodes.get(a).w, 112);
  assert.equal(res.nodes.get(b).w, 72);
  assert.equal(res.nodes.get(c).w, 92);
});

test('authored min-width: 24px floor is respected exactly', () => {
  const floored = el({ minWidth: 24, height: 10 }, [text('ABCDEFGH', { whiteSpace: 'nowrap' })]);
  const autoItem = el({ height: 10 }, [text('ABCDEFGH', { whiteSpace: 'nowrap' })]);
  const root = el({ display: 'flex', width: 100 }, [floored, autoItem]);
  const res = run(root);
  assert.equal(res.nodes.get(floored).w, 24);
  assert.equal(res.nodes.get(autoItem).w, 80);
});

test('definite width above min-content does not raise the floor to the width (§4.5 outward suggestion)', () => {
  // Item with width:200px around 50px of nowrap content: its automatic
  // minimum is the content-based min-content (50px), not the specified
  // 200px, so the sibling's 100px min-content wins the remaining space.
  const wide = el({ width: 200, height: 10 }, [text('HELLO', { whiteSpace: 'nowrap' })]);
  const autoItem = el({ height: 10 }, [text('WORLDWORLD', { whiteSpace: 'nowrap' })]);
  const root = el({ display: 'flex', width: 120 }, [wide, autoItem]);
  const res = run(root);
  assert.equal(res.nodes.get(wide).w, 50);
  assert.equal(res.nodes.get(autoItem).w, 100);
});

test('definite width below content size caps the automatic floor at the specified size', () => {
  // Outward specified size suggestion (§4.5): an item with width:30px around
  // 100px of nowrap content freezes at 30px (the smaller suggestion wins),
  // leaving the rest of the overflow to its min-width:0 sibling.
  const narrow = el({ width: 30, height: 10 }, [text('WORLDWORLD', { whiteSpace: 'nowrap' })]);
  const shrinkable = el({ minWidth: 0, height: 10 }, [text('WORLDWORLD', { whiteSpace: 'nowrap' })]);
  const root = el({ display: 'flex', width: 80 }, [narrow, shrinkable]);
  const res = run(root);
  assert.equal(res.nodes.get(narrow).w, 30);
  assert.equal(res.nodes.get(shrinkable).w, 50);
});
