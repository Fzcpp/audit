/**
 * M504: StyleRecord v2 word 85 (`STYLE_V2_WORD.VERTICAL_ALIGN`) keyword emission.
 *
 * Pins:
 *   - the Rust style kernel emits the `vertical-align` keyword code on word 85
 *     (STYLE_V2_ENUM.verticalAlign: baseline 1, middle 2, top 3, bottom 4,
 *     text-top 5, text-bottom 6, sub 7, super 8) for every CSS keyword,
 *     matching the `V2_VERTICAL_ALIGN` table in
 *     `crates/audit-style-kernel/src/contract.rs`;
 *   - numeric values (px/%/em, plain zero, ch/calc, invalid) keep word 85 == 0
 *     and ride the rev1 numeric words 122/123;
 *   - `vertical-align: inherit` copies the parent keyword code into word 85.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_REV1_VERTICAL_ALIGN_UNIT,
  STYLE_V2_REV1_WORD,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el } from './helpers.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

// Kernel `V2_VERTICAL_ALIGN` table pinned from
// crates/audit-style-kernel/src/contract.rs (identical order to the layout
// kernel `TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS` and STYLE_V2_ENUM.verticalAlign).
const KERNEL_VERTICAL_ALIGN = Object.freeze({
  baseline: 1,
  middle: 2,
  top: 3,
  bottom: 4,
  'text-top': 5,
  'text-bottom': 6,
  sub: 7,
  super: 8,
});

const f32bits = (value) => new Uint32Array(new Float32Array([value]).buffer)[0] >>> 0;

test('M504 word 85: kernel runtime rows match the pinned Rust kernel table for every vertical-align value', () => {
  const cases = [
    ['baseline', 'baseline', 1, 0, 0],
    ['middle', 'middle', 2, 0, 0],
    ['top', 'top', 3, 0, 0],
    ['bottom', 'bottom', 4, 0, 0],
    ['text-top', 'text-top', 5, 0, 0],
    ['text-bottom', 'text-bottom', 6, 0, 0],
    ['sub', 'sub', 7, 0, 0],
    ['super', 'super', 8, 0, 0],
    ['px', '2px', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, f32bits(2)],
    ['pct', '-10%', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.percent, f32bits(-10)],
    ['em', '1.5em', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.em, f32bits(1.5)],
    ['zero', '0', 0, STYLE_V2_REV1_VERTICAL_ALIGN_UNIT.px, 0],
    ['ch', '2ch', 0, 0, 0],
    ['calc', 'calc(1px + 2px)', 0, 0, 0],
    ['upper', 'MIDDLE', 2, 0, 0],
    ['bogus', 'bogus', 0, 0, 0],
  ];
  const rules = cases.map(([cls, value]) => ({
    selector: `.va-${cls}`,
    declarations: { 'vertical-align': value },
  }));
  rules.push({ selector: '.va-plain', declarations: { color: 'rgb(1, 2, 3)' } });
  const classes = cases.map(([cls]) => `va-${cls}`).concat('va-plain');
  const nodes = classes.map((cls) => el('div', { className: cls }));
  const root = doc(nodes);

  const h = createKernelTestHarness(rules);
  try {
    h.resolveTree(root, { viewport: VIEWPORT });
    for (const [cls, value, word85, unit, valueBits] of cases) {
      const node = nodes[classes.indexOf(`va-${cls}`)];
      const row = h.getStyleRecordV2(node);
      assert.ok(row && row.length === 128, `va-${cls}: kernel row present`);
      assert.equal(row[STYLE_V2_WORD.VERTICAL_ALIGN], word85, `va-${cls} (${value}): word 85`);
      assert.equal(row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_UNIT], unit, `va-${cls} (${value}): rev1 unit word 122`);
      assert.equal(row[STYLE_V2_REV1_WORD.VERTICAL_ALIGN_VALUE], valueBits, `va-${cls} (${value}): rev1 value word 123`);
    }
    const plain = h.getStyleRecordV2(nodes[classes.length - 1]);
    assert.equal(plain[STYLE_V2_WORD.VERTICAL_ALIGN], 0, 'undeclared vertical-align stays off word 85');
  } finally {
    h.dispose();
  }

  // Independent literal spot checks from the pinned KERNEL_VERTICAL_ALIGN table.
  for (const [keyword, code] of Object.entries(KERNEL_VERTICAL_ALIGN)) {
    assert.equal(STYLE_V2_ENUM.verticalAlign[keyword], code, `${keyword}: enum table matches kernel table`);
    const entry = cases.find(([cls]) => cls === keyword);
    assert.ok(entry, `${keyword}: case present`);
    assert.equal(entry[2], code, `${keyword}: literal word 85 code`);
  }
});

test('M504 word 85: vertical-align: inherit copies the parent keyword into word 85', () => {
  const parent = el('div', { className: 'va-parent' });
  const child = el('div', { className: 'va-child' });
  parent.childNodes.push(child);
  child.parentNode = parent;
  const root = doc([parent]);
  const h = createKernelTestHarness([
    { selector: '.va-parent', declarations: { 'vertical-align': 'middle' } },
    { selector: '.va-child', declarations: { 'vertical-align': 'inherit' } },
  ]);
  try {
    h.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(h.getStyleRecordV2(parent)[STYLE_V2_WORD.VERTICAL_ALIGN], 2, 'parent middle');
    assert.equal(h.getStyleRecordV2(child)[STYLE_V2_WORD.VERTICAL_ALIGN], 2, 'child inherits middle');
  } finally {
    h.dispose();
  }
});
