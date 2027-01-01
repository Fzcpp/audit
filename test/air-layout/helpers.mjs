import fs from 'node:fs';
import {
  createRustLayout,
  setDefaultLayoutWasmSource,
} from '../../src/air-layout/rust-layout.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';

setDefaultLayoutWasmSource(new Uint8Array(fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))));

const defaultLayoutEngine = createRustLayout();
export function layoutTree(root, options) {
  return defaultLayoutEngine.layoutTree(root, options);
}

export function createRawLayout(options = {}) {
  const rust = createRustLayout(options);
  return {
    ...rust,
    layoutTree(root, callOptions = {}) {
      return rust.layoutTree(root, callOptions);
    },
    layoutPseudos(root, callOptions = {}) {
      return rust.layoutTree(root, callOptions).pseudos;
    },
    layoutSticky(root, callOptions = {}) {
      return rust.layoutTree(root, callOptions).sticky;
    },
  };
}

const LENGTH_PROPS = [
  'left', 'top', 'right', 'bottom', 'width', 'height', 'minWidth', 'maxWidth', 'minHeight', 'maxHeight',
  'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
  'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
  'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth',
];
const ENUM_PROPS = [
  'display', 'position', 'boxSizing', 'overflowX', 'overflowY',
  'flexDirection', 'flexWrap', 'alignItems', 'justifyContent', 'whiteSpace',
];
const SCALAR_PROPS = ['flexGrow', 'flexShrink', 'fontSize', 'opacity'];

function len(spec) {
  if (typeof spec === 'number') return spec;
  const s = String(spec).trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s === 'none') return 'none';
  if (s.endsWith('%')) return { value: Number(s.slice(0, -1)), unit: 'percent' };
  if (s.endsWith('px')) return { value: Number(s.slice(0, -2)), unit: 'px' };
  return { value: Number(s), unit: 'px' };
}

// Builds a 128-word StyleRecord v2 row, the only style input the layout kernel
// and the JS bridge accept.
export function makeStyle(spec = {}) {
  const fields = {};
  for (const prop of LENGTH_PROPS) if (spec[prop] !== undefined) fields[prop] = len(spec[prop]);
  for (const prop of ENUM_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  for (const prop of SCALAR_PROPS) if (spec[prop] !== undefined) fields[prop] = spec[prop];
  if (spec.gapX !== undefined) fields.columnGap = len(spec.gapX);
  if (spec.gapY !== undefined) fields.rowGap = len(spec.gapY);
  if (spec.lineHeight !== undefined) {
    fields.lineHeight = typeof spec.lineHeight === 'number'
      ? { value: spec.lineHeight, unit: 'px' }
      : spec.lineHeight;
  }
  if (spec.overflow !== undefined) { fields.overflowX = spec.overflow; fields.overflowY = spec.overflow; }
  if (spec.padding !== undefined) {
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`padding${side}`] = len(spec.padding);
  }
  if (spec.border !== undefined) {
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`border${side}Width`] = len(spec.border);
  }
  if (spec.margin !== undefined) {
    for (const side of ['Top', 'Right', 'Bottom', 'Left']) fields[`margin${side}`] = len(spec.margin);
  }
  return encodeStyleRecordV2(fields);
}

export function el(styleSpec, children = [], extra = {}) {
  const record = styleSpec && styleSpec.__record ? styleSpec.__record : makeStyle(styleSpec || {});
  return Object.assign({
    tag: 'DIV',
    nodeType: 1,
    children,
    childNodes: children,
    record,
    styleRecordV2: record,
  }, extra);
}

export function text(value, styleSpec = {}) {
  const record = makeStyle(styleSpec);
  return { type: 'text', text: value, record, styleRecordV2: record };
}

export function getStyleRecord(node) {
  return node && node.record ? node.record : null;
}

export function layout(root, options = {}) {
  const { viewport = { width: 800, height: 600 }, ...rest } = options;
  return layoutTree(root, { getStyleRecord, viewport, ...rest });
}

export function charMeasurer(charWidth = 10, lineHeight = 20) {
  const calls = [];
  const fn = (input) => {
    calls.push(input);
    return { width: input.text.length * charWidth, height: lineHeight };
  };
  fn.calls = calls;
  return fn;
}

export function assertClose(actual, expected, eps = 1e-9, message = '') {
  if (Math.abs(actual - expected) > eps) {
    throw new Error(`${message || 'assertClose'}: expected ${expected}, got ${actual}`);
  }
}
