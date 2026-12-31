import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import './wasm-default.mjs';

function lengthSpec(spec) {
  if (typeof spec === 'number') return { value: spec, unit: 'px' };
  const raw = String(spec).trim().toLowerCase();
  if (raw.endsWith('%')) return { value: Number(raw.slice(0, -1)), unit: 'percent' };
  if (raw.endsWith('px')) return { value: Number(raw.slice(0, -2)), unit: 'px' };
  return { value: Number(raw), unit: 'px' };
}

function styleRecord(spec = {}) {
  const fields = {};
  if (spec.width !== undefined) fields.width = lengthSpec(spec.width);
  if (spec.whiteSpace !== undefined) fields.whiteSpace = spec.whiteSpace;
  return encodeStyleRecordV2(fields);
}

function el(spec, children = []) {
  const node = { tag: 'DIV', nodeType: 1, children, childNodes: children, styleRecordV2: styleRecord(spec) };
  for (const child of children) child.parentNode = node;
  return node;
}

function text(value, spec = {}) {
  return { type: 'text', text: value, styleRecordV2: styleRecord(spec) };
}

function charMeasurer(charWidth = 10, lineHeight = 20) {
  const fn = (input) => ({ width: input.text.length * charWidth, height: lineHeight });
  return fn;
}

function layout(root, options = {}) {
  const engine = createLayoutEngine();
  const getStyleRecord = (node) => (node && node.styleRecordV2 ? node.styleRecordV2 : null);
  return engine.layoutTree(root, {
    getStyleRecord,
    getStyleRecordV2: getStyleRecord,
    viewport: { width: 800, height: 600 },
    ...options,
  });
}

function lineWidths(value, width, styleSpec) {
  const t = text(value, styleSpec || {});
  const root = el({ width }, [t]);
  const res = layout(root, { measureTextRun: charMeasurer(10, 20) });
  const tb = res.nodes.get(t);
  assert.ok(tb, `layout box for ${JSON.stringify(value)}`);
  return tb.lines.map((l) => l.w);
}

// M1051: the preserve-spaces path (pre-wrap / break-spaces) wraps per
// character; kinsoku must apply there too — no line starts with 。, no line
// ends with an opening bracket.
test('kinsoku preserve: pre-wrap never strands opening bracket at line end', () => {
  assert.deepEqual(lineWidths('ABC（DE', 40, { whiteSpace: 'pre-wrap' }), [30, 30]);
});

test('kinsoku preserve: pre-wrap exact-fit punctuation stays on the line', () => {
  assert.deepEqual(lineWidths('ABCD。EF', 50, { whiteSpace: 'pre-wrap' }), [50, 20]);
  assert.deepEqual(lineWidths('ABCD。（EF', 50, { whiteSpace: 'pre-wrap' }), [50, 30]);
});
