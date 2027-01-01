/**
 * SRH kernel test harness self-test: literal CSS-spec assertions against the
 * real unified core `crates/audit-core/dist/audit_core.wasm` through
 * `test/air-style/helpers/kernel-test-harness.mjs`.
 *
 * No `StyleResolver` oracle is imported: every expected value is a handwritten
 * CSS spec literal.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createKernelTestHarness,
  encodeKernelRules,
} from './kernel-test-harness.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../../src/air-style/kernel-common.mjs';
import { normalizeStyleRecordV2Only, readV2F32 } from '../../../src/air-runtime/style-record-v2-normalize.mjs';
import { STYLE_V2_ENUM, STYLE_V2_UNIT, STYLE_V2_WORD } from '../../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD } from '../../../src/air-contracts/style-side-tables-core.mjs';
import { DIRTY } from '../../../src/air-contracts/vnode-contract.mjs';
import { doc, el } from '../helpers.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const NARROW = Object.freeze({ width: 400, height: 800 });

const LENGTH_WORD_PREFIX = Object.freeze({
  width: 'WIDTH',
  marginTop: 'MARGIN_TOP',
  marginRight: 'MARGIN_RIGHT',
  marginBottom: 'MARGIN_BOTTOM',
  marginLeft: 'MARGIN_LEFT',
  paddingTop: 'PADDING_TOP',
  paddingRight: 'PADDING_RIGHT',
  paddingBottom: 'PADDING_BOTTOM',
  paddingLeft: 'PADDING_LEFT',
});

function viewOfRow(row) {
  const lengths = {};
  for (const [field, prefix] of Object.entries(LENGTH_WORD_PREFIX)) {
    lengths[field] = {
      unit: row[STYLE_V2_WORD[`${prefix}_UNIT`]],
      value: readV2F32(row, STYLE_V2_WORD[`${prefix}_VALUE`]),
    };
  }
  return {
    lengths,
    enums: { display: row[STYLE_V2_WORD.DISPLAY] },
    scalars: { fontSize: { value: readV2F32(row, STYLE_V2_WORD.FONT_SIZE_VALUE) } },
    paint: {
      color: [
        readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_R),
        readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_G),
        readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_B),
        readV2F32(row, STYLE_V2_PAINT_WORD.COLOR_A),
      ],
    },
  };
}

function fieldsOf(harness, node, pseudo) {
  const row = pseudo === undefined
    ? harness.getStyleRecordV2(node)
    : harness.getStyleRecordV2(node, pseudo);
  return viewOfRow(row);
}

function assertClose(actual, expected, label, eps = 1e-5) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${actual} to be within ${eps} of ${expected}`,
  );
}

function assertColor(actual, hex, label) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  assertClose(actual[0], r, `${label} r`);
  assertClose(actual[1], g, `${label} g`);
  assertClose(actual[2], b, `${label} b`);
  assertClose(actual[3], 1, `${label} a`);
}

function assertLength(len, unit, value, label) {
  assert.equal(len.unit, unit, `${label} unit`);
  assertClose(len.value, value, `${label} value`);
}

test('harness forwards the kernel facade surface and reports unified-core mode', () => {
  const harness = createKernelTestHarness([]);
  try {
    assert.equal(harness.mode, 'unified-core');
    assert.equal(harness.kernelKind, 'adapter');
    assert.equal(harness.name, 'style-kernel-resolver');
    assert.equal(harness.recordWords, 128);
    for (const name of [
      'resolveTree', 'resolveDirty', 'resolveNode', 'resolvePseudo',
      'getStyleRecordV2', 'getStyleRecordV2SideTables', 'getGridStyle',
      'getMarginAuto', 'getTableStyle', 'getPseudoContent', 'getContentInfo',
      'getComputedBox', 'setRules', 'dispose',
    ]) {
      assert.equal(typeof harness[name], 'function', `${name} is callable`);
    }
    assert.ok(harness.rulesBytes instanceof Uint8Array);
    assert.deepEqual(Array.from(harness.rulesBytes.slice(0, 4)), [0x41, 0x50, 0x52, 0x31], 'APR1 magic');
    assert.equal(harness.kernel, harness.kernel);
    assert.equal(typeof harness.kernel.resolveTree, 'function');
  } finally {
    harness.dispose();
  }
});

test('class selector + descendant combinator resolves color and width', () => {
  const harness = createKernelTestHarness([
    { selector: '.card', declarations: { color: '#123456', width: '120px' } },
    { selector: '.card .title', declarations: { color: '#ff0000', width: '50%' } },
  ]);
  try {
    const card = el('div', { className: 'card' });
    const wrap = el('div');
    const title = el('span', { className: 'title' });
    wrap.childNodes.push(title);
    title.parentNode = wrap;
    card.childNodes.push(wrap);
    wrap.parentNode = card;
    const root = doc([card]);
    const res = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(res.nodeErrors.length, 0);
    assert.equal(res.styles, null, 'kernel mode emits no v1 records');

    const cardFields = fieldsOf(harness, card);
    assertColor(cardFields.paint.color, '#123456', '.card color');
    assertLength(cardFields.lengths.width, STYLE_V2_UNIT.px, 120, '.card width');

    const titleFields = fieldsOf(harness, title);
    assertColor(titleFields.paint.color, '#ff0000', '.card .title color');
    assertLength(titleFields.lengths.width, STYLE_V2_UNIT.percent, 50, '.card .title width');
  } finally {
    harness.dispose();
  }
});

test('!important overrides higher specificity and inline normal; inline !important wins', () => {
  const harness = createKernelTestHarness([
    { selector: '.target', declarations: { color: '#ff0000 !important', width: '10px !important' } },
    { selector: '#target.target', declarations: { color: '#00ff00', width: '20px' } },
    { selector: '.imp', declarations: { color: { value: '#ff0000', important: true } } },
    { selector: '#imp.imp', declarations: { color: '#00ff00' } },
    { selector: '.inl', declarations: { color: '#ff0000' } },
    { selector: '.inl-imp', declarations: { color: '#ff0000 !important' } },
  ]);
  try {
    const target = el('div', { id: 'target', className: 'target' });
    const imp = el('div', { id: 'imp', className: 'imp' });
    const inlineNormal = el('div', { className: 'inl', style: { color: '#0000ff' } });
    const inlineVsImp = el('div', { className: 'inl-imp', style: { color: '#0000ff' } });
    const inlineImportant = el('div', { className: 'inl-imp', style: { color: '#00ff00 !important' } });
    harness.resolveTree(doc([target, imp, inlineNormal, inlineVsImp, inlineImportant]), { viewport: VIEWPORT });

    const tf = fieldsOf(harness, target);
    assertColor(tf.paint.color, '#ff0000', 'author !important beats higher specificity normal');
    assertLength(tf.lengths.width, STYLE_V2_UNIT.px, 10, '!important width');

    assertColor(fieldsOf(harness, imp).paint.color, '#ff0000', 'object-form important flag wins');
    assertColor(fieldsOf(harness, inlineNormal).paint.color, '#0000ff', 'inline normal beats author normal');
    assertColor(fieldsOf(harness, inlineVsImp).paint.color, '#ff0000', 'author !important beats inline normal');
    assertColor(fieldsOf(harness, inlineImportant).paint.color, '#00ff00', 'inline !important beats author !important');
  } finally {
    harness.dispose();
  }
});

test('inheritance: color/font-size inherit, margin/padding do not; explicit inherit works', () => {
  const harness = createKernelTestHarness([
    {
      selector: '.parent',
      declarations: { color: '#123456', 'margin-left': '20px', 'padding-left': '12px', 'font-size': '20px' },
    },
    { selector: '.explicit', declarations: { color: 'inherit', 'margin-left': 'inherit' } },
  ]);
  try {
    const parent = el('div', { className: 'parent' });
    const child = el('span');
    const explicit = el('span', { className: 'explicit' });
    parent.childNodes.push(child, explicit);
    child.parentNode = parent;
    explicit.parentNode = parent;
    harness.resolveTree(doc([parent]), { viewport: VIEWPORT });

    const pf = fieldsOf(harness, parent);
    assertColor(pf.paint.color, '#123456', 'parent color');
    assertLength(pf.lengths.marginLeft, STYLE_V2_UNIT.px, 20, 'parent margin-left');
    assertLength(pf.lengths.paddingLeft, STYLE_V2_UNIT.px, 12, 'parent padding-left');
    assertClose(pf.scalars.fontSize.value, 20, 'parent font-size');

    const cf = fieldsOf(harness, child);
    assertColor(cf.paint.color, '#123456', 'child inherits color');
    assertClose(cf.scalars.fontSize.value, 20, 'child inherits font-size');
    assertLength(cf.lengths.marginLeft, STYLE_V2_UNIT.px, 0, 'child margin-left not inherited');
    assertLength(cf.lengths.paddingLeft, STYLE_V2_UNIT.px, 0, 'child padding-left not inherited');

    const ef = fieldsOf(harness, explicit);
    assertColor(ef.paint.color, '#123456', 'explicit color: inherit');
    assertLength(ef.lengths.marginLeft, STYLE_V2_UNIT.px, 20, 'explicit margin-left: inherit');
  } finally {
    harness.dispose();
  }
});

test('pseudo-elements: ::before content/color/display, ::after none, unmatched null', () => {
  const harness = createKernelTestHarness([
    { selector: '.badge::before', declarations: { content: '"NEW"', color: '#ff0000', display: 'inline-block' } },
    { selector: '.badge::after', declarations: { content: 'none' } },
    { selector: '.plain::before', declarations: { color: '#00ff00' } },
  ]);
  try {
    const badge = el('div', { className: 'badge' });
    const plain = el('div', { className: 'plain' });
    harness.resolveTree(doc([badge, plain]), { viewport: VIEWPORT });

    assert.deepEqual(
      harness.getPseudoContent(badge, '::before', { viewport: VIEWPORT }),
      { kind: 'string', raw: '"NEW"', text: 'NEW', unsupported: [] },
    );
    assert.deepEqual(
      harness.getPseudoContent(badge, '::after', { viewport: VIEWPORT }),
      { kind: 'none', raw: 'none', text: '', unsupported: [] },
    );
    assert.equal(harness.getPseudoContent(plain, '::before', { viewport: VIEWPORT }), null);
    assert.deepEqual(
      harness.getContentInfo(badge, '::before', { viewport: VIEWPORT }),
      { kind: 'string', raw: '"NEW"', text: 'NEW', unsupported: [] },
    );

    const pseudoRow = harness.resolvePseudo(badge, '::before', { viewport: VIEWPORT });
    assert.ok(pseudoRow instanceof Uint32Array);
    assert.equal(pseudoRow.length, 128);
    const pseudoFields = viewOfRow(pseudoRow);
    assert.equal(pseudoFields.enums.display, STYLE_V2_ENUM.display['inline-block']);
    assertColor(pseudoFields.paint.color, '#ff0000', '::before color');
  } finally {
    harness.dispose();
  }
});

test('display:none and default base-hide rules (style/head hidden, opt-outable)', () => {
  const rules = [{ selector: '.hide', declarations: { display: 'none', width: '100px' } }];
  const harness = createKernelTestHarness(rules);
  try {
    const hide = el('div', { className: 'hide' });
    const styleEl = el('style');
    const head = el('head');
    harness.resolveTree(doc([hide, styleEl, head]), { viewport: VIEWPORT });
    assert.equal(fieldsOf(harness, hide).enums.display, STYLE_V2_ENUM.display.none);
    assert.equal(fieldsOf(harness, styleEl).enums.display, STYLE_V2_ENUM.display.none, 'style hidden by base-hide rule');
    assert.equal(fieldsOf(harness, head).enums.display, STYLE_V2_ENUM.display.none, 'head hidden by base-hide rule');
    assert.equal(harness.rules.includeBaseHideRules, true);
    assert.equal(harness.rules.appendedRuleCount, 1);
  } finally {
    harness.dispose();
  }

  const bare = createKernelTestHarness({ rules, includeBaseHideRules: false });
  try {
    const styleEl = el('style');
    const head = el('head');
    bare.resolveTree(doc([styleEl, head]), { viewport: VIEWPORT });
    assert.equal(fieldsOf(bare, styleEl).enums.display, STYLE_V2_ENUM.display.block);
    assert.equal(fieldsOf(bare, head).enums.display, STYLE_V2_ENUM.display.block);
    assert.equal(bare.rules.includeBaseHideRules, false);
    assert.equal(bare.rules.appendedRuleCount, 0);
  } finally {
    bare.dispose();
  }
});

test('margin/padding computed values (px, em, %, vw) and getMarginAuto', () => {
  const harness = createKernelTestHarness([
    { selector: '.box', declarations: { margin: '10px 20px 30px 40px', padding: '1em 2% 3px 4vw' } },
    { selector: '.auto', declarations: { margin: '0 auto', width: '200px' } },
  ]);
  try {
    const box = el('div', { className: 'box' });
    const auto = el('div', { className: 'auto' });
    harness.resolveTree(doc([box, auto]), { viewport: VIEWPORT });
    const bf = fieldsOf(harness, box);
    assertLength(bf.lengths.marginTop, STYLE_V2_UNIT.px, 10, 'margin-top');
    assertLength(bf.lengths.marginRight, STYLE_V2_UNIT.px, 20, 'margin-right');
    assertLength(bf.lengths.marginBottom, STYLE_V2_UNIT.px, 30, 'margin-bottom');
    assertLength(bf.lengths.marginLeft, STYLE_V2_UNIT.px, 40, 'margin-left');
    assertLength(bf.lengths.paddingTop, STYLE_V2_UNIT.px, 16, '1em at 16px font-size');
    assertLength(bf.lengths.paddingRight, STYLE_V2_UNIT.px, 20, '2% of 1000px viewport');
    assertLength(bf.lengths.paddingBottom, STYLE_V2_UNIT.px, 3, 'padding-bottom');
    assertLength(bf.lengths.paddingLeft, STYLE_V2_UNIT.px, 40, '4vw of 1000px viewport');
    assert.deepEqual(harness.getMarginAuto(auto), { top: false, right: true, bottom: false, left: true });
  } finally {
    harness.dispose();
  }
});

test('setRules rebuilds the kernel session: new rules apply, old rules drop', () => {
  const harness = createKernelTestHarness([
    { selector: '.a', declarations: { color: '#ff0000' } },
    { selector: '.b', declarations: { color: '#00ff00' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const b = el('div', { className: 'b' });
    harness.resolveTree(doc([a, b]), { viewport: VIEWPORT });
    assertColor(fieldsOf(harness, a).paint.color, '#ff0000', 'initial .a');
    assertColor(fieldsOf(harness, b).paint.color, '#00ff00', 'initial .b');

    const returned = harness.setRules([
      { selector: '.a', declarations: { color: '#0000ff', width: '80px' } },
    ]);
    assert.equal(returned, harness, 'setRules returns the harness');
    assert.deepEqual(Array.from(harness.rulesBytes.slice(0, 4)), [0x41, 0x50, 0x52, 0x31]);

    const a2 = el('div', { className: 'a' });
    const b2 = el('div', { className: 'b' });
    harness.resolveTree(doc([a2, b2]), { viewport: VIEWPORT });
    const af = fieldsOf(harness, a2);
    assertColor(af.paint.color, '#0000ff', 'new .a color');
    assertLength(af.lengths.width, STYLE_V2_UNIT.px, 80, 'new .a width');
    assertColor(fieldsOf(harness, b2).paint.color, '#000000', 'old .b rule dropped -> initial black');
  } finally {
    harness.dispose();
  }
});

test('media queries match by viewport bounds, media strings and pointer context', () => {
  const harness = createKernelTestHarness([
    { selector: '.m', media: { minWidth: 800 }, declarations: { width: '120px', color: '#ff0000' } },
    { selector: '.m', media: '(max-width: 500px)', declarations: { width: '60px', color: '#0000ff' } },
    { selector: '.p', media: '(pointer: coarse)', declarations: { color: '#ff0000' } },
  ]);
  try {
    const m = el('div', { className: 'm' });
    const p = el('div', { className: 'p' });
    const root = doc([m, p]);

    harness.resolveTree(root, { viewport: VIEWPORT });
    const wide = fieldsOf(harness, m);
    assertLength(wide.lengths.width, STYLE_V2_UNIT.px, 120, 'min-width:800 at 1000px');
    assertColor(wide.paint.color, '#ff0000', 'wide media color');
    assertColor(fieldsOf(harness, p).paint.color, '#000000', 'pointer:coarse inactive on fine pointer');

    harness.resolveTree(root, { viewport: NARROW });
    const narrow = fieldsOf(harness, m);
    assertLength(narrow.lengths.width, STYLE_V2_UNIT.px, 60, 'max-width:500 at 400px');
    assertColor(narrow.paint.color, '#0000ff', 'narrow media color');

    harness.resolveTree(root, { viewport: { width: 400, height: 800, pointer: 'coarse' } });
    assertColor(fieldsOf(harness, p).paint.color, '#ff0000', 'pointer:coarse active on coarse viewport');
  } finally {
    harness.dispose();
  }
});

test('dispose fails closed: resolves throw DISPOSED, getters read null, setRules throws', () => {
  const harness = createKernelTestHarness([
    { selector: '.a', declarations: { color: '#ff0000' } },
  ]);
  const a = el('div', { className: 'a' });
  harness.resolveTree(doc([a]), { viewport: VIEWPORT });
  assertColor(fieldsOf(harness, a).paint.color, '#ff0000', 'resolved before dispose');
  assert.equal(harness.dispose(), true, 'first dispose returns true');
  assert.equal(harness.dispose(), false, 'second dispose returns false');
  assert.equal(harness.disposed, true);

  for (const [label, fn] of [
    ['resolveTree', () => harness.resolveTree(doc([a]), { viewport: VIEWPORT })],
    ['resolveNode', () => harness.resolveNode(a, { viewport: VIEWPORT })],
    ['resolveDirty', () => harness.resolveDirty([{ node: a, mask: DIRTY.CLASS }], { viewport: VIEWPORT })],
    ['setRules', () => harness.setRules([{ selector: '.a', declarations: { color: '#00ff00' } }])],
  ]) {
    assert.throws(
      fn,
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.DISPOSED,
      `${label} throws DISPOSED`,
    );
  }
  assert.equal(harness.getStyleRecordV2(a), null);
  assert.equal(harness.getPseudoContent(a, '::before', { viewport: VIEWPORT }), null);
});

test('resolveNode equals getStyleRecordV2; resolveDirty diffs changed rows', () => {
  const harness = createKernelTestHarness([
    { selector: '.a', declarations: { color: '#ff0000' } },
    { selector: '.b', declarations: { color: '#0000ff' } },
    { selector: '.a .child', declarations: { width: '40px' } },
    { selector: '.child', declarations: { width: '7px' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const child = el('span', { className: 'child' });
    a.childNodes.push(child);
    child.parentNode = a;
    const b = el('div', { className: 'b' });
    const root = doc([a, b]);
    const first = harness.resolveTree(root, { viewport: VIEWPORT });
    assert.equal(first.recomputedCount, 3, 'doc + a + child + b elements');

    const row = harness.resolveNode(a, { viewport: VIEWPORT });
    assert.ok(row instanceof Uint32Array);
    assert.equal(row.length, 128);
    assert.deepEqual(Array.from(row), Array.from(harness.getStyleRecordV2(a)));
    assert.equal(harness.resolveNode(null, { viewport: VIEWPORT }), null);

    a.className = 'b';
    const dirty = harness.resolveDirty([{ node: a, mask: DIRTY.CLASS }], { viewport: VIEWPORT });
    assert.equal(dirty.recomputedCount, 2, 'a and its child recomputed');
    assert.equal(dirty.cacheHitCount, 1, 'unchanged sibling b is a cache hit');
    assert.deepEqual(new Set(dirty.recomputedNodes), new Set([a, child]));
    assertColor(fieldsOf(harness, a).paint.color, '#0000ff', 'a now matches .b');
    assertLength(fieldsOf(harness, child).lengths.width, STYLE_V2_UNIT.px, 7, 'descendant rule no longer matches');

    const noop = harness.resolveDirty([{ node: a, mask: DIRTY.CLASS }], { viewport: VIEWPORT });
    assert.equal(noop.recomputedCount, 0);
    assert.equal(noop.cacheHitCount, 3);
  } finally {
    harness.dispose();
  }
});

test('kernel getters decode table, grid and computed-box side tables', () => {
  const harness = createKernelTestHarness([
    {
      selector: '.t',
      declarations: {
        display: 'table', tableLayout: 'fixed', borderCollapse: 'collapse',
        borderSpacing: '4px 6px', captionSide: 'bottom', emptyCells: 'hide',
      },
    },
    {
      selector: '.g',
      declarations: { display: 'grid', gridTemplateColumns: '1fr 1fr', rowGap: '8px', columnGap: '12px' },
    },
    {
      selector: '.box',
      declarations: { objectFit: 'cover', filter: 'blur(2px)', fontStyle: 'italic', fontVariantNumeric: 'tabular-nums' },
    },
  ]);
  try {
    const t = el('div', { className: 't' });
    const g = el('div', { className: 'g' });
    const box = el('div', { className: 'box' });
    const plain = el('div');
    harness.resolveTree(doc([t, g, box, plain]), { viewport: VIEWPORT });

    assert.deepEqual(harness.getTableStyle(t), {
      tableLayout: 'fixed',
      borderCollapse: 'collapse',
      borderSpacing: '4px 6px',
      captionSide: 'bottom',
      emptyCells: 'hide',
    });
    const grid = harness.getGridStyle(g);
    assert.deepEqual(grid.templateColumns, [{ type: 'fr', value: 1 }, { type: 'fr', value: 1 }]);
    assert.equal(grid.columnGap, 12);
    assert.equal(grid.rowGap, 8);

    const boxExtras = harness.getComputedBox(box);
    assert.equal(boxExtras.relevant, true);
    assert.equal(boxExtras.objectFit, 'cover');
    assert.deepEqual(boxExtras.filter, [{ type: 'blur', value: 2 }]);
    assert.equal(boxExtras.fontStyle, 'italic');
    assert.deepEqual(boxExtras.fontVariantNumeric, ['tabular-nums']);
    assert.equal(harness.getComputedBox(plain).relevant, false);
    assert.equal(harness.getTableStyle(plain), null);
    assert.equal(harness.getGridStyle(plain), null);
  } finally {
    harness.dispose();
  }
});

test('declaration forms: camelCase, CSS text, tuples, objects and important flags', () => {
  const harness = createKernelTestHarness([
    { selector: '.camel', declarations: { marginLeft: '20px', paddingTop: '12px', fontSize: '18px' } },
    { selector: '.tuple', declarations: [['color', '#0000ff'], ['width', '30px', true]] },
    { selector: '.tuple', declarations: [['width', '10px']] },
    { selector: '.objarr', declarations: [{ property: 'width', value: '40px' }, { name: 'color', value: '#00ff00' }] },
    { selector: '.text', declarations: 'color: #112233; width: 50px !important' },
    { selector: '.text', declarations: 'width: 5px' },
    { selector: '.textarr', declarations: ['margin-left: 7px', 'margin-right: 9px !important'] },
    { selector: '.textarr', declarations: 'margin-right: 1px' },
    { selector: '.skip', declarations: { color: '', width: null } },
    { selector: '.lit::before', declarations: { content: '"a !important"' } },
  ]);
  try {
    const camel = el('div', { className: 'camel' });
    const tuple = el('div', { className: 'tuple' });
    const objarr = el('div', { className: 'objarr' });
    const text = el('div', { className: 'text' });
    const textarr = el('div', { className: 'textarr' });
    const skip = el('div', { className: 'skip' });
    const lit = el('div', { className: 'lit' });
    harness.resolveTree(doc([camel, tuple, objarr, text, textarr, skip, lit]), { viewport: VIEWPORT });

    const cf = fieldsOf(harness, camel);
    assertLength(cf.lengths.marginLeft, STYLE_V2_UNIT.px, 20, 'camelCase marginLeft');
    assertLength(cf.lengths.paddingTop, STYLE_V2_UNIT.px, 12, 'camelCase paddingTop');
    assertClose(cf.scalars.fontSize.value, 18, 'camelCase fontSize');

    const tf = fieldsOf(harness, tuple);
    assertColor(tf.paint.color, '#0000ff', 'tuple color');
    assertLength(tf.lengths.width, STYLE_V2_UNIT.px, 30, 'tuple important width beats later normal');

    const of = fieldsOf(harness, objarr);
    assertLength(of.lengths.width, STYLE_V2_UNIT.px, 40, 'object property/name width');
    assertColor(of.paint.color, '#00ff00', 'object name color');

    const xf = fieldsOf(harness, text);
    assertColor(xf.paint.color, '#112233', 'CSS text color');
    assertLength(xf.lengths.width, STYLE_V2_UNIT.px, 50, 'CSS text !important beats later normal');

    const af = fieldsOf(harness, textarr);
    assertLength(af.lengths.marginLeft, STYLE_V2_UNIT.px, 7, 'array CSS text margin-left');
    assertLength(af.lengths.marginRight, STYLE_V2_UNIT.px, 9, 'array CSS text !important margin-right');

    const sf = fieldsOf(harness, skip);
    assertLength(sf.lengths.width, STYLE_V2_UNIT.autoKeyword, 0, 'null declaration skipped');
    assertColor(sf.paint.color, '#000000', 'empty declaration skipped');

    assert.deepEqual(
      harness.getPseudoContent(lit, '::before', { viewport: VIEWPORT }),
      { kind: 'string', raw: '"a !important"', text: 'a !important', unsupported: [] },
    );
  } finally {
    harness.dispose();
  }
});

test('harness options: defaultFontSize, uaDefaults and precompiledRules bytes input', () => {
  const bytes = encodeKernelRules([{ selector: '.em', declarations: { 'font-size': '1em' } }]);
  const harness = createKernelTestHarness(bytes, { defaultFontSize: 20 });
  try {
    assert.equal(harness.defaultFontSize, 20);
    const em = el('div', { className: 'em' });
    harness.resolveTree(doc([em]), { viewport: VIEWPORT });
    assertClose(fieldsOf(harness, em).scalars.fontSize.value, 20, '1em resolves against defaultFontSize');
    assert.equal(harness.getRootFontSize(em, { viewport: VIEWPORT }), 20);
  } finally {
    harness.dispose();
  }

  const withUa = createKernelTestHarness({ rules: [], uaDefaults: true });
  const withoutUa = createKernelTestHarness({ rules: [], uaDefaults: false });
  try {
    const hidden = el('div', { attributes: { hidden: true } });
    withUa.resolveTree(doc([hidden]), { viewport: VIEWPORT });
    withoutUa.resolveTree(doc([hidden]), { viewport: VIEWPORT });
    assert.equal(fieldsOf(withUa, hidden).enums.display, STYLE_V2_ENUM.display.none, 'UA [hidden] rule hides');
    assert.equal(fieldsOf(withoutUa, hidden).enums.display, STYLE_V2_ENUM.display.block, 'uaDefaults:false disables UA rules');
  } finally {
    withUa.dispose();
    withoutUa.dispose();
  }
});

test('encodeKernelRules and harness fail closed with TypeError on unsupported inputs', () => {
  assert.throws(() => encodeKernelRules(null), TypeError);
  assert.throws(() => encodeKernelRules([{ selector: 42, declarations: {} }]), TypeError);
  assert.throws(() => encodeKernelRules([{ selector: '.a', declarations: { color: ['red'] } }]), TypeError);
  assert.throws(() => encodeKernelRules([{ selector: '.a', declarations: { color: { important: true } } }]), TypeError);
  assert.throws(() => encodeKernelRules([{ selector: '.a', declarations: 42 }]), TypeError);
  assert.throws(() => encodeKernelRules([{ selector: '.a', declarations: {}, media: ['(min-width: 1px)'] }]), TypeError);
  assert.throws(() => encodeKernelRules([{ selector: '.a', declarations: { color: 'red' }, media: { 'min-width': 'wide' } }]), TypeError);
  assert.throws(() => encodeKernelRules([{ selector: '.a[', declarations: {} }]), Error, 'invalid selector fails closed');

  assert.throws(() => createKernelTestHarness('nope'), TypeError);
  assert.throws(() => createKernelTestHarness({ rules: [], precompiledRules: new Uint8Array(0) }), TypeError);
  assert.throws(() => createKernelTestHarness({ rules: 'not-an-array' }), TypeError);
  const harness = createKernelTestHarness([]);
  try {
    assert.throws(() => harness.setRules('nope'), TypeError);
    assert.throws(() => harness.setRules([{ selector: '.a', declarations: { color: ['red'] } }]), TypeError);
  } finally {
    harness.dispose();
  }
});

test('media bound objects accept kebab-case aliases (min-width)', () => {
  const harness = createKernelTestHarness([
    { selector: '.k', media: { 'min-width': 800 }, declarations: { width: '90px' } },
  ]);
  try {
    const k = el('div', { className: 'k' });
    const root = doc([k]);
    harness.resolveTree(root, { viewport: VIEWPORT });
    assertLength(fieldsOf(harness, k).lengths.width, STYLE_V2_UNIT.px, 90, 'kebab media alias matches wide viewport');
    harness.resolveTree(root, { viewport: NARROW });
    assertLength(fieldsOf(harness, k).lengths.width, STYLE_V2_UNIT.autoKeyword, 0, 'kebab media alias inactive narrow');
  } finally {
    harness.dispose();
  }
});
