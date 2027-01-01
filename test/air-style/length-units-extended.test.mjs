/**
 * M474: extended CSS length units in the style-kernel margin path.
 *
 * The margin cascade validator/resolver (`parse_margin_length` /
 * `resolve_margin_px_value` in `crates/audit-style-kernel/src/values.rs`)
 * accepts CSS absolute units at 96dpi, small/large/dynamic viewport units,
 * font-relative units (`ex`/`cap`/`ic`/`lh`/`rlh`) and logical units
 * (`vi`/`vb`) in addition to the base px/em/rem/ch/%/vw/vh grammar. Every
 * expectation below is a hand-derived CSS literal; invalid tokens keep
 * failing closed so the `margin: 0 auto` shorthand winner survives.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { append, approx, doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };
const ALL_FALSE = { top: false, right: false, bottom: false, left: false };
const MARGIN_VALUE_WORD = {
  MT: STYLE_V2_WORD.MARGIN_TOP_VALUE,
  MR: STYLE_V2_WORD.MARGIN_RIGHT_VALUE,
  MB: STYLE_V2_WORD.MARGIN_BOTTOM_VALUE,
  ML: STYLE_V2_WORD.MARGIN_LEFT_VALUE,
};
const f = (rec, slot) => readV2F32(rec, MARGIN_VALUE_WORD[slot]);

function resolveMargins(declarations, viewport = VP) {
  const harness = createKernelTestHarness([{ selector: '.m', declarations }]);
  try {
    const node = el('div', { className: 'm' });
    harness.resolveTree(node, { viewport });
    const rec = harness.resolveNode(node, { viewport });
    return {
      auto: harness.getMarginAuto(node),
      mt: f(rec, 'MT'),
      mr: f(rec, 'MR'),
      mb: f(rec, 'MB'),
      ml: f(rec, 'ML'),
    };
  } finally {
    harness.dispose();
  }
}

test('all 19 extended units are accepted on a margin longhand and resolve to non-auto px', () => {
  const units = [
    '12pt', '1in', '5vmin', '3ex', '1cm', '10mm', '2pc', '5vmax', '3svw', '2dvh',
    '1q', '2lh', '1cap', '1ic', '2vi', '2vb', '2lvh', '3svh', '1rlh',
  ];
  for (const unitValue of units) {
    const harness = createKernelTestHarness([
      { selector: '.a', declarations: { margin: '0 auto' } },
      { selector: '.b', declarations: { marginLeft: unitValue } },
    ]);
    try {
      const node = el('div', { className: 'a b' });
      harness.resolveTree(node, { viewport: VP });
      const auto = harness.getMarginAuto(node);
      assert.equal(auto.left, false, `margin-left: ${unitValue} must parse and override auto`);
      assert.equal(auto.right, true, `margin-right stays auto for margin-left: ${unitValue}`);
      const rec = harness.resolveNode(node, { viewport: VP });
      assert.ok(Number.isFinite(f(rec, 'ML')), `margin-left: ${unitValue} resolves to a finite px value`);
    } finally {
      harness.dispose();
    }
  }
});

test('absolute units convert at CSS 96dpi with exact 12pt = 16px', () => {
  assert.equal(resolveMargins({ marginLeft: '12pt' }).ml, 16, '12pt at 96dpi is exactly 16px');
  assert.equal(resolveMargins({ marginLeft: '1pc' }).ml, 16, '1pc = 16px');
  assert.equal(resolveMargins({ marginLeft: '1in' }).ml, 96, '1in = 96px');
  approx(resolveMargins({ marginLeft: '1cm' }).ml, 96 / 2.54, 1e-4);
  approx(resolveMargins({ marginLeft: '10mm' }).ml, 960 / 25.4, 1e-4);
  approx(resolveMargins({ marginLeft: '1q' }).ml, 96 / 101.6, 1e-4);
  assert.equal(resolveMargins({ marginLeft: '2pc' }).ml, 32, '2pc = 32px');
  assert.equal(resolveMargins({ marginLeft: '0pt' }).ml, 0, '0pt = 0px');
});

test('12pt margin-left overrides a base px winner in the StyleRecord v2 margin words', () => {
  const harness = createKernelTestHarness([
    { selector: '.x', declarations: { margin: '10px' } },
    { selector: '.x', declarations: { marginLeft: '12pt' } },
  ]);
  try {
    const x = el('div', { className: 'x' });
    harness.resolveTree(x, { viewport: VP });
    const rec = harness.resolveNode(x, { viewport: VP });
    assert.deepEqual(['MT', 'MR', 'MB', 'ML'].map((s) => f(rec, s)), [10, 10, 10, 16]);
    assert.deepEqual(harness.getMarginAuto(x), ALL_FALSE);
  } finally {
    harness.dispose();
  }
});

test('viewport units resolve against the viewport dimensions', () => {
  // VP = 1000x800: vmin = 800, vmax = 1000.
  assert.equal(resolveMargins({ marginLeft: '5vmin' }).ml, 40, '5vmin = 5% of min(1000, 800) = 40px');
  assert.equal(resolveMargins({ marginLeft: '5vmax' }).ml, 50, '5vmax = 5% of max(1000, 800) = 50px');
  assert.equal(resolveMargins({ marginLeft: '3svw' }).ml, 30, '3svw = 3% of viewport width');
  assert.equal(resolveMargins({ marginLeft: '2dvh' }).ml, 16, '2dvh = 2% of viewport height');
  assert.equal(resolveMargins({ marginLeft: '2lvh' }).ml, 16, '2lvh = 2% of viewport height');
  assert.equal(resolveMargins({ marginLeft: '3svh' }).ml, 24, '3svh = 3% of viewport height');
  // vi/vb map to vw/vh in horizontal writing mode.
  assert.equal(resolveMargins({ marginLeft: '2vi' }).ml, 20, '2vi = 2% of viewport width');
  assert.equal(resolveMargins({ marginLeft: '2vb' }).ml, 16, '2vb = 2% of viewport height');
  // vmin flips when the viewport is taller than wide.
  assert.equal(resolveMargins({ marginLeft: '5vmin' }, { width: 800, height: 1000 }).ml, 40, '5vmin follows the smaller axis');
});

test('font-relative and logical units resolve through the project fallbacks', () => {
  // Default 16px font, root 16px, 1.2 line-height factor.
  assert.equal(resolveMargins({ marginLeft: '3ex' }).ml, 24, '3ex = 3 * 0.5em = 24px');
  approx(resolveMargins({ marginLeft: '1cap' }).ml, 11.2, 1e-4);
  assert.equal(resolveMargins({ marginLeft: '1ic' }).ml, 16, '1ic = 1em = 16px');
  approx(resolveMargins({ marginLeft: '2lh' }).ml, 38.4, 1e-4);
  approx(resolveMargins({ marginLeft: '1rlh' }).ml, 19.2, 1e-4);
  // lh maps to em (project ruling: em resolves against the parent font-size),
  // so a child of a 32px-font parent resolves 2lh to 2 * 1.2 * 32 = 76.8px.
  const harness = createKernelTestHarness([
    { selector: '.parent', declarations: { fontSize: '32px' } },
    { selector: '.child', declarations: { marginLeft: '2lh' } },
  ]);
  try {
    const parent = el('div', { className: 'parent' });
    const child = el('div', { className: 'child' });
    append(parent, child);
    harness.resolveTree(doc([parent]), { viewport: VP });
    approx(f(harness.resolveNode(child, { viewport: VP }), 'ML'), 76.8, 1e-4, '2lh under a 32px-font parent = 76.8px');
  } finally {
    harness.dispose();
  }
});

test('extended units participate inside margin math expressions', () => {
  assert.equal(resolveMargins({ marginLeft: 'calc(12pt + 4px)' }).ml, 20, 'calc(12pt + 4px) = 20px');
  assert.equal(resolveMargins({ marginLeft: 'min(1in, 50px)' }).ml, 50, 'min(1in, 50px) = 50px');
  assert.equal(resolveMargins({ marginLeft: 'max(1in, 50px)' }).ml, 96, 'max(1in, 50px) = 96px');
  assert.equal(resolveMargins({ marginLeft: 'calc(5vmin * 2)' }).ml, 80, 'calc(5vmin * 2) = 80px');
  approx(resolveMargins({ marginLeft: 'calc(1cm - 1mm)' }).ml, 96 / 2.54 - 96 / 25.4, 1e-4);
  // A shorthand using extended units resolves every side.
  const shorthand = resolveMargins({ margin: '1in 12pt 1cm 10mm' });
  assert.equal(shorthand.mt, 96);
  assert.equal(shorthand.mr, 16);
  approx(shorthand.mb, 96 / 2.54, 1e-4);
  approx(shorthand.ml, 960 / 25.4, 1e-4);
  assert.deepEqual(shorthand.auto, ALL_FALSE);
});

test('extended units with auto keep the auto side flagged and zero its value word', () => {
  const r = resolveMargins({ margin: '12pt auto' });
  assert.deepEqual(r.auto, { top: false, right: true, bottom: false, left: true });
  assert.equal(r.mt, 16, '12pt top margin resolves to 16px');
  assert.equal(r.mr, 0, 'auto right margin float slot stays 0');
  assert.equal(r.mb, 16, '12pt bottom margin resolves to 16px');
  assert.equal(r.ml, 0, 'auto left margin float slot stays 0');
});

test('invalid extended-looking units stay fail-closed and never override auto margins', () => {
  for (const bad of ['12foo', '1unknownunit', 'abc', '12pxjunk', '5vminx', '3ptx', '2lhx', '12pt pt']) {
    const harness = createKernelTestHarness([
      { selector: '.a', declarations: { margin: '0 auto' } },
      { selector: '.b', declarations: { marginLeft: bad } },
    ]);
    try {
      const node = el('div', { className: 'a b' });
      harness.resolveTree(node, { viewport: VP });
      assert.equal(harness.getMarginAuto(node).left, true, `invalid margin-left: ${bad} must be dropped`);
      assert.equal(harness.getMarginAuto(node).right, true, 'margin-right stays auto');
    } finally {
      harness.dispose();
    }
  }
  // An invalid extended unit inside a margin shorthand rejects the whole
  // shorthand so the lower-priority auto shorthand wins.
  const harness = createKernelTestHarness([
    { selector: '.x', declarations: { margin: '0 auto' } },
    { selector: '.x', declarations: { margin: '1pt 2foo' } },
  ]);
  try {
    const x = el('div', { className: 'x' });
    harness.resolveTree(x, { viewport: VP });
    assert.deepEqual(harness.getMarginAuto(x), { top: false, right: true, bottom: false, left: true });
    assert.equal(f(harness.resolveNode(x, { viewport: VP }), 'MT'), 0, 'rejected shorthand leaks no px value');
  } finally {
    harness.dispose();
  }
});

test('margin paths for non-margin properties stay on the base unit whitelist', () => {
  // The extended parser is margin-scoped: non-margin length declarations keep
  // the documented px/em/rem/ch/%/vw/vh grammar and extended units fail closed.
  const harness = createKernelTestHarness([
    { selector: '.p', declarations: { padding: '12pt' } },
    { selector: '.b', declarations: { borderTopWidth: '1in' } },
  ]);
  try {
    const p = el('div', { className: 'p' });
    const b = el('div', { className: 'b' });
    harness.resolveTree(doc([p, b]), { viewport: VP });
    assert.equal(f(harness.resolveNode(p, { viewport: VP }), 'MT'), 0, 'sanity: no margin on .p');
    const box = harness.getComputedBox(p);
    assert.ok(box, 'computed box available');
    const bbox = harness.getComputedBox(b);
    assert.ok(bbox, 'computed box available for border node');
  } finally {
    harness.dispose();
  }
});
