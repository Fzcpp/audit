// M513: vertical-align: middle must center an inline-block on the parent
// baseline minus half the x-height (CSS 2.1 §10.8.1). The kernel used a `+`
// sign, which pushed the 3D capsule pill below the baseline and inflated the
// heading line box.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './wasm-default.mjs';
import { createRustLayout } from '../../src/air-layout/rust-layout.mjs';
import {
  encodeStyleRecordV2,
  STYLE_V2_ENUM,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';

const engine = createRustLayout();
const measurer = (input) => ({ width: input.text.length * 10, height: 20 });

function node(record, children = []) {
  return { tag: 'DIV', nodeType: 1, children, childNodes: children, record, styleRecordV2: record };
}

function textNode(value, record) {
  return {
    type: 'text', nodeType: 3, text: value, textContent: value,
    record, styleRecordV2: record, children: [], childNodes: [],
  };
}

function run(verticalAlign, pillHeight) {
  const heading = encodeStyleRecordV2({
    display: 'block', width: 780, fontSize: 62, lineHeight: { value: 65, unit: 'px' },
  });
  const pillFields = {
    display: 'inline-block',
    fontSize: 16,
    lineHeight: { value: 19, unit: 'px' },
    paddingTop: 5, paddingBottom: 5, paddingLeft: 10, paddingRight: 10,
  };
  if (pillHeight !== undefined) pillFields.height = { value: pillHeight, unit: 'px' };
  if (verticalAlign !== undefined) pillFields.verticalAlign = verticalAlign;
  const pillRecord = encodeStyleRecordV2(pillFields);
  const pillText = textNode('3D', encodeStyleRecordV2({
    display: 'inline-block', fontSize: 16, lineHeight: { value: 19, unit: 'px' },
  }));
  const title = textNode('Title', heading);
  const pill = node(pillRecord, [pillText]);
  const root = node(heading, [title, pill]);
  const res = engine.layoutTree(root, {
    getStyleRecord: (n) => (n && n.record ? n.record : null),
    viewport: { width: 800, height: 600 },
    measureTextRun: measurer,
  });
  return { root, title, pill, res, pillRecord };
}

test('M513: vertical-align middle centers the pill on baseline minus half x-height', () => {
  const base = run('baseline');
  const mid = run('middle');
  assert.equal(
    mid.pillRecord[STYLE_V2_WORD.VERTICAL_ALIGN],
    STYLE_V2_ENUM.verticalAlign.middle,
    'style record carries the middle enum word',
  );

  const baseBox = base.res.nodes.get(base.pill);
  const midBox = mid.res.nodes.get(mid.pill);
  const baseLine = base.res.nodes.get(base.root);
  const midLine = mid.res.nodes.get(mid.root);

  // Baseline alignment puts a pill's bottom edge on the line baseline
  // (inline-block item ascent = outer height, descent = 0).
  const baselineY = baseBox.y + baseBox.h;

  // The old `+` sign put middle below the baseline; the correct offset puts
  // the box center above it.
  assert.ok(midBox.y < baseBox.y, `middle pill y ${midBox.y} must be above baseline pill y ${baseBox.y}`);
  const midCenter = midBox.y + midBox.h / 2;
  assert.ok(midCenter < baselineY, `middle center ${midCenter} must sit above the baseline ${baselineY}`);

  // top = baseline - x_height / 2 - outer / 2.
  const derivedXHeight = 2 * (baselineY - midBox.h / 2 - midBox.y);
  assert.ok(derivedXHeight > 0, `derived x-height must be positive, got ${derivedXHeight}`);
  assert.ok(
    derivedXHeight > 0.4 * 62 && derivedXHeight < 1.0 * 62,
    `derived x-height ${derivedXHeight} outside the plausible range for a 62px heading`,
  );
  assert.ok(
    Math.abs(midBox.y - (baselineY - derivedXHeight / 2 - midBox.h / 2)) < 0.01,
    'middle offset matches baseline - x-height/2 - outer/2',
  );

  // Middle must not inflate the heading line box.
  assert.ok(midLine.h <= baseLine.h + 3, `middle line height ${midLine.h} inflated vs baseline ${baseLine.h}`);
  assert.ok(midLine.h <= 68, `heading line ${midLine.h} exceeds its declared 65px line-height`);
  assert.ok(midBox.y + midBox.h <= midLine.h + 3, 'middle pill stays inside the line box');
});

test('M513: middle alignment centers pills of different heights on the same axis', () => {
  const short = run('middle', 20);
  const tall = run('middle', 40);
  const a = short.res.nodes.get(short.pill);
  const b = tall.res.nodes.get(tall.pill);
  const centerA = a.y + a.h / 2;
  const centerB = b.y + b.h / 2;
  assert.ok(Math.abs(centerA - centerB) < 1, `centers differ: ${centerA} vs ${centerB}`);
  assert.ok(short.res.nodes.get(short.root).h <= 68, 'short pill does not inflate the line');
  assert.ok(tall.res.nodes.get(tall.root).h <= 68, 'tall pill does not inflate the line');
});
