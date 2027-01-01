/**
 * EMCHFIX: em/ch on non-font-size length slots (width, max-width, ...) must
 * resolve against the element's own computed font-size, matching CSS Values
 * and Units: `em` is relative to the font-size of the element itself (except
 * on font-size, where it is relative to the parent), and `ch` likewise uses
 * the element's own font-size (1ch = 0.5em in the kernel's approximation).
 *
 * Parent font-size 22px, child font-size 11px:
 *   width: 4em       -> 4 * 11 = 44px  (regression would be 88px)
 *   max-width: 20ch  -> 20 * 11 * 0.5 = 110px (regression would be 220px)
 *   max-width: 34ch  -> 34 * 11 * 0.5 = 187px (regression would be 374px)
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { doc, el, append } from '../air-style/helpers.mjs';
import { STYLE_V2_UNIT, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

function f32Of(word) {
  const b = new ArrayBuffer(4);
  new DataView(b).setUint32(0, word >>> 0, true);
  return new DataView(b).getFloat32(0, true);
}

function resolveChild(rules) {
  const harness = createKernelTestHarness(rules);
  const parent = el('div', { className: 'parent' });
  const child = el('div', { className: 'child' });
  append(parent, child);
  try {
    harness.resolveTree(doc([parent]), { viewport: VIEWPORT });
    const row = harness.getStyleRecordV2(child);
    assert.ok(row instanceof Uint32Array && row.length === 128, 'child StyleRecord v2 row is 128 words');
    return {
      widthUnit: row[STYLE_V2_WORD.WIDTH_UNIT],
      widthPx: f32Of(row[STYLE_V2_WORD.WIDTH_VALUE]),
      maxWidthUnit: row[STYLE_V2_WORD.MAX_WIDTH_UNIT],
      maxWidthPx: f32Of(row[STYLE_V2_WORD.MAX_WIDTH_VALUE]),
    };
  } finally {
    harness.dispose();
  }
}

test('em and ch on non-font-size length slots use element own font-size, not parent font-size', () => {
  const r = resolveChild([
    { selector: '.parent', declarations: { 'font-size': '22px' } },
    { selector: '.child', declarations: { 'font-size': '11px', width: '4em', 'max-width': '20ch' } },
  ]);
  assert.equal(r.widthUnit, STYLE_V2_UNIT.px, 'width 4em folds to px unit');
  assert.ok(
    Math.abs(r.widthPx - 44) < 0.5,
    `width 4em on 11px element must be 44px (not 88px from 22px parent), got ${r.widthPx}`,
  );
  assert.equal(r.maxWidthUnit, STYLE_V2_UNIT.px, 'max-width 20ch folds to px unit');
  assert.ok(
    Math.abs(r.maxWidthPx - 110) < 0.5,
    `max-width 20ch on 11px element must be ~110px (not 220px from 22px parent), got ${r.maxWidthPx}`,
  );
});

test('34ch on an 11px element resolves to 187px, not the parent-based 374px', () => {
  const r = resolveChild([
    { selector: '.parent', declarations: { 'font-size': '22px' } },
    { selector: '.child', declarations: { 'font-size': '11px', 'max-width': '34ch' } },
  ]);
  assert.equal(r.maxWidthUnit, STYLE_V2_UNIT.px, 'max-width 34ch folds to px unit');
  assert.ok(
    Math.abs(r.maxWidthPx - 187) < 0.5,
    `max-width 34ch on 11px element must be ~187px (not 374px from 22px parent), got ${r.maxWidthPx}`,
  );
});
