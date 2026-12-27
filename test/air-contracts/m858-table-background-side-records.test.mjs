// M858: table style side table (tableLayout / borderCollapse /
// borderSpacing / captionSide / emptyCells) and background size/position
// token validators on BoxExtras, mirroring the real producers:
// - air-vnode style-grammar.mjs keyword/length grammars + the
//   CSSStyleDeclaration longhand store (author strings kept verbatim);
// - air-style values.mjs parseLength grammar for length tokens;
// - air-assembly background-layers / air-runtime normalizeBoxExtras
//   channels stay untouched: absent fields validate, and the seven new
//   fields drop through normalizeBoxExtras (no consumer invented here).
// Mutation teeth: dropping a BOX_EXTRAS_FIELDS entry or a per-field check
// turns the self-check / rejection tests red; dropping the CSSStyleDeclaration
// parity pins turns the producer test red.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BACKGROUND_POSITION_KEYWORDS,
  BACKGROUND_SIZE_KEYWORDS,
  BORDER_COLLAPSE_KEYWORDS,
  BOX_EXTRAS_FIELDS,
  CAPTION_SIDE_KEYWORDS,
  EMPTY_CELLS_KEYWORDS,
  TABLE_LAYOUT_KEYWORDS,
  TABLE_STYLE_DEFAULT,
  TABLE_STYLE_FIELDS,
  validateBackgroundPositionRecord,
  validateBackgroundSizeRecord,
  validateBoxExtrasRecord,
  validateTableStyleRecord,
} from '../../src/air-contracts/side-records.mjs';
import { validateSideRecordContracts } from '../../src/air-contracts/validate.mjs';
import { createStyleDeclaration } from '../../src/air-vnode/style.mjs';
import { isValidLonghandValue } from '../../src/air-vnode/style-grammar.mjs';
import { parseLength } from '../../src/air-style/values.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { normalizeBoxExtras } from '../../src/air-runtime/render-plan.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const VP = { width: 1000, height: 800 };

test('M858 keyword tables and defaults mirror the producer vocabularies', () => {
  assert.deepEqual([...TABLE_LAYOUT_KEYWORDS], ['auto', 'fixed']);
  assert.deepEqual([...BORDER_COLLAPSE_KEYWORDS], ['separate', 'collapse']);
  assert.deepEqual([...CAPTION_SIDE_KEYWORDS], ['top', 'bottom']);
  assert.deepEqual([...EMPTY_CELLS_KEYWORDS], ['show', 'hide']);
  assert.deepEqual([...BACKGROUND_SIZE_KEYWORDS], ['auto', 'cover', 'contain']);
  assert.deepEqual([...BACKGROUND_POSITION_KEYWORDS], ['left', 'right', 'top', 'bottom', 'center']);
  assert.deepEqual([...TABLE_STYLE_FIELDS], ['tableLayout', 'borderCollapse', 'borderSpacing', 'captionSide', 'emptyCells']);
  assert.deepEqual({ ...TABLE_STYLE_DEFAULT }, { tableLayout: 'auto', borderCollapse: 'separate', borderSpacing: '0px', captionSide: 'top', emptyCells: 'show' });
  for (const table of [TABLE_LAYOUT_KEYWORDS, BORDER_COLLAPSE_KEYWORDS, CAPTION_SIDE_KEYWORDS, EMPTY_CELLS_KEYWORDS, BACKGROUND_SIZE_KEYWORDS, BACKGROUND_POSITION_KEYWORDS]) {
    assert.equal(Object.isFrozen(table), true);
  }
});

test('M858 BOX_EXTRAS_FIELDS declares the five table fields and both background tokens', () => {
  for (const field of ['tableLayout', 'borderCollapse', 'borderSpacing', 'captionSide', 'emptyCells', 'backgroundSize', 'backgroundPosition']) {
    assert.ok(BOX_EXTRAS_FIELDS.includes(field), `${field} must be declared`);
  }
  assert.equal(new Set(BOX_EXTRAS_FIELDS).size, BOX_EXTRAS_FIELDS.length, 'BOX_EXTRAS_FIELDS stays duplicate-free');
});

test('M858 table keywords accept only canonical lowercase enums (or null/absent)', () => {
  const cases = [
    ['tableLayout', TABLE_LAYOUT_KEYWORDS],
    ['borderCollapse', BORDER_COLLAPSE_KEYWORDS],
    ['captionSide', CAPTION_SIDE_KEYWORDS],
    ['emptyCells', EMPTY_CELLS_KEYWORDS],
  ];
  for (const [field, keywords] of cases) {
    for (const good of keywords) {
      assert.equal(validateBoxExtrasRecord({ [field]: good }, { strict: true }).ok, true, `${field}=${good}`);
      assert.equal(validateTableStyleRecord({ [field]: good }, { strict: true }).ok, true, `tableStyle.${field}=${good}`);
    }
    assert.equal(validateBoxExtrasRecord({ [field]: null }, { strict: true }).ok, true, `${field}=null`);
    assert.equal(validateBoxExtrasRecord({}).ok, true, `${field} absent`);
    for (const bad of ['bogus', 'FIXED', 'Auto', '', ' fixed', 0, true, [], {}]) {
      const r = validateBoxExtrasRecord({ [field]: bad }, { strict: true });
      assert.equal(r.ok, false, `${field}=${JSON.stringify(bad)} must fail`);
      assert.match(r.errors.join(' '), new RegExp(field));
      assert.equal(validateBoxExtrasRecord({ [field]: bad }).ok, false, `${field} must fail non-strict`);
      assert.equal(validateTableStyleRecord({ [field]: bad }).ok, false, `tableStyle.${field} must fail`);
    }
    const bomb = { get [field]() { throw new Error('hostile'); } };
    assert.equal(validateBoxExtrasRecord(bomb, { strict: true }).ok, false, `${field} throwing getter fails closed`);
    assert.equal(validateTableStyleRecord(bomb).ok, false, `tableStyle.${field} throwing getter fails closed`);
  }
  assert.equal(validateBoxExtrasRecord({ captionSide: 'left' }).ok, false, 'captionSide left/right are field-mapper values, not the M823 subset');
  assert.equal(validateBoxExtrasRecord({ emptyCells: 'hidden' }).ok, false, 'emptyCells uses show|hide, not visibility keywords');
});

test('M858 borderSpacing accepts one or two non-negative length tokens only', () => {
  for (const good of ['0', '0px', '2px', '2px 4px', '1.5em', '10PX', 'calc(2px + 3px)', 'calc(2px + 3px) 4px']) {
    assert.equal(validateBoxExtrasRecord({ borderSpacing: good }, { strict: true }).ok, true, `borderSpacing=${good}`);
    assert.equal(validateTableStyleRecord({ borderSpacing: good }).ok, true, `tableStyle.borderSpacing=${good}`);
  }
  assert.equal(validateBoxExtrasRecord({ borderSpacing: null }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  for (const bad of ['-2px', '-0.5px', '50%', '10%', 'auto', 'auto auto', '1px 2px 3px', 'bogus', '10deg', '10', '', '  ', 'calc(100% - 10px)', 'calc(-2px)', 2, ['2px'], {}]) {
    const r = validateBoxExtrasRecord({ borderSpacing: bad }, { strict: true });
    assert.equal(r.ok, false, `borderSpacing=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /borderSpacing/);
    assert.equal(validateBoxExtrasRecord({ borderSpacing: bad }).ok, false, 'must fail non-strict too');
  }
  // Producer parity: every accepted non-calc token parses via parseLength
  // as a non-negative length without a percentage unit.
  for (const token of ['0px', '2px', '1.5em']) {
    const len = parseLength(token);
    assert.ok(len !== null && len.value >= 0 && len.unit !== '%', `parseLength(${token})`);
  }
  assert.equal(parseLength('50%').unit, '%', 'percentage parses but border-spacing rejects it');
  assert.equal(parseLength('auto').unit, 'auto', 'auto parses as a keyword unit but border-spacing rejects it');
});

test('M858 backgroundSize validates per-layer size tokens', () => {
  for (const good of ['auto', 'cover', 'contain', '100px', '50%', '100px 50%', 'auto auto', 'auto 50%', 'calc(100% - 10px) auto', '100px 50%, contain', 'cover, 10px', '0']) {
    assert.equal(validateBoxExtrasRecord({ backgroundSize: good }, { strict: true }).ok, true, `backgroundSize=${good}`);
    assert.equal(validateBackgroundSizeRecord(good, { strict: true }).ok, true, `backgroundSizeRecord=${good}`);
  }
  assert.equal(validateBackgroundSizeRecord(null).ok, true);
  assert.equal(validateBackgroundSizeRecord(undefined).ok, true);
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  for (const bad of ['cover contain', 'contain cover', 'cover 100px', 'bogus', 'COVER', 'Cover', '', ' ', '100px 50% 10px', 'auto auto auto', '10deg', 'none', ',', '100px,', ',100px', 100, ['cover'], {}]) {
    const r = validateBoxExtrasRecord({ backgroundSize: bad }, { strict: true });
    assert.equal(r.ok, false, `backgroundSize=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /backgroundSize/);
    assert.equal(validateBackgroundSizeRecord(bad).ok, false, 'must fail non-strict too');
  }
  const bomb = { get backgroundSize() { throw new Error('hostile'); } };
  assert.equal(validateBoxExtrasRecord(bomb, { strict: true }).ok, false, 'throwing getter fails closed');
  assert.equal(validateBackgroundSizeRecord(bomb).ok, false);
});

test('M858 backgroundPosition validates per-layer position tokens including 4-value form', () => {
  for (const good of ['left', 'center', 'top', '10px', '50%', 'center top', 'left top', '10px 20%', 'right 10px bottom 20px', 'left 10px top', 'calc(100% - 10px) center', 'center top, right bottom', 'left, 10px 20px']) {
    assert.equal(validateBoxExtrasRecord({ backgroundPosition: good }, { strict: true }).ok, true, `backgroundPosition=${good}`);
    assert.equal(validateBackgroundPositionRecord(good, { strict: true }).ok, true, `backgroundPositionRecord=${good}`);
  }
  assert.equal(validateBackgroundPositionRecord(null).ok, true);
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  for (const bad of ['auto', 'auto auto', 'cover', 'bogus junk', '', ' ', 'left right top bottom center', '10deg', 'none', ',', 'left,', 0, ['left'], {}]) {
    const r = validateBoxExtrasRecord({ backgroundPosition: bad }, { strict: true });
    assert.equal(r.ok, false, `backgroundPosition=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /backgroundPosition/);
    assert.equal(validateBackgroundPositionRecord(bad).ok, false, 'must fail non-strict too');
  }
});

test('M858 table style record passes TABLE_STYLE_DEFAULT and closes shape in strict mode', () => {
  assert.deepEqual(validateTableStyleRecord(TABLE_STYLE_DEFAULT, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateTableStyleRecord(null), { ok: true, errors: [] });
  assert.deepEqual(validateTableStyleRecord(undefined), { ok: true, errors: [] });
  assert.deepEqual(validateTableStyleRecord({}), { ok: true, errors: [] });
  assert.equal(validateTableStyleRecord({ tableLayout: 'fixed', bogus: 1 }).ok, true, 'non-strict tolerates unknown fields');
  const closed = validateTableStyleRecord({ tableLayout: 'fixed', bogus: 1 }, { strict: true });
  assert.equal(closed.ok, false);
  assert.match(closed.errors.join(' '), /tableStyle\.bogus is not a declared field/);
  for (const hostile of ['fixed', 42, ['fixed'], new Map(), Object.create(null)]) {
    const r = validateTableStyleRecord(hostile);
    if (hostile !== null && typeof hostile === 'object' && Object.getPrototypeOf(hostile) === null) {
      assert.equal(r.ok, true, 'null-prototype record with no fields passes');
    } else {
      assert.equal(r.ok, false, `tableStyle=${String(hostile)} must fail`);
    }
  }
  const full = { tableLayout: 'fixed', borderCollapse: 'collapse', borderSpacing: '2px 4px', captionSide: 'bottom', emptyCells: 'hide' };
  assert.deepEqual(validateTableStyleRecord(full, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateBoxExtrasRecord(full, { strict: true }), { ok: true, errors: [] });
});

test('M858 real CSSStyleDeclaration longhand values validate on BoxExtras (producer parity)', () => {
  // The real producer of these strings today is air-vnode: the grammar
  // accepts the value and the declaration block stores it verbatim.
  const good = [
    ['background-size', 'cover'],
    ['background-size', '100px 50%'],
    ['background-size', 'calc(100% - 10px) auto'],
    ['background-position', 'center top'],
    ['background-position', 'right 10px bottom 20px'],
    ['background-position-x', '10px'],
    ['border-spacing', '2px 4px'],
    ['table-layout', 'fixed'],
    ['border-collapse', 'collapse'],
    ['caption-side', 'bottom'],
    ['empty-cells', 'hide'],
  ];
  for (const [prop, value] of good) {
    const decl = createStyleDeclaration();
    decl.setProperty(prop, value);
    assert.equal(decl.getPropertyValue(prop), value, `${prop} stored verbatim`);
  }
  for (const [prop, value] of [
    ['backgroundSize', 'cover'], ['backgroundSize', '100px 50%'], ['backgroundSize', 'calc(100% - 10px) auto'],
    ['backgroundPosition', 'center top'], ['backgroundPosition', 'right 10px bottom 20px'],
    ['borderSpacing', '2px 4px'], ['tableLayout', 'fixed'], ['borderCollapse', 'collapse'],
    ['captionSide', 'bottom'], ['emptyCells', 'hide'],
  ]) {
    assert.equal(isValidLonghandValue(prop, value), true, `grammar accepts ${prop}=${value}`);
    assert.equal(validateBoxExtrasRecord({ [prop]: value }, { strict: true }).ok, true, `contract accepts ${prop}`);
  }
  // Grammar dynamic pass-through values stay valid contract tokens here too
  // (calc forms above); grammar-rejected garbage stays rejected.
  for (const bad of ['cover contain', 'auto auto']) {
    assert.equal(isValidLonghandValue('backgroundSize', bad), bad === 'auto auto');
  }
  assert.equal(validateBoxExtrasRecord({ backgroundSize: 'cover contain' }).ok, false);
  assert.equal(validateBoxExtrasRecord({ backgroundPosition: 'auto auto' }).ok, false);
});

test('M858 real resolver records stay strict-valid and normalize channel drops the seven fields', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.t', declarations: { display: 'table', tableLayout: 'fixed', borderCollapse: 'collapse', borderSpacing: '2px 4px', captionSide: 'bottom', emptyCells: 'hide', backgroundSize: 'cover', backgroundPosition: 'center top', backgroundImage: 'url(a.png)' } },
    { selector: '.plain', declarations: { backgroundImage: 'url(a.png)' } },
  ]);
  const t = el('table', { className: 't' });
  const plain = el('div', { className: 'plain' });
  r.resolveTree(doc([t, plain]), { viewport: VP });
  // Pre-fix probe: getBoxExtras returns null for both (resolver emits none
  // of the seven); the contract must not invent resolver emission. Absent
  // fields and the backgroundLayers side channel validate instead.
  assert.equal(r.getBoxExtras(t), null, 'resolver does not emit the table/background tokens through BoxExtras today');
  assert.deepEqual(r.getBackgroundLayers(t), [{ type: 'url', url: 'a.png' }]);
  assert.deepEqual(validateBoxExtrasRecord({ backgroundLayers: r.getBackgroundLayers(t) }, { strict: true }), { ok: true, errors: [] });
  assert.deepEqual(validateBoxExtrasRecord(r.getBoxExtras(plain), { strict: true }), { ok: true, errors: [] });
  // The additive slot record carrying the author values strict-validates,
  // and normalizeBoxExtras (air-runtime) drops all seven without error.
  const slot = { tableLayout: 'fixed', borderCollapse: 'collapse', borderSpacing: '2px 4px', captionSide: 'bottom', emptyCells: 'hide', backgroundSize: 'cover', backgroundPosition: 'center top' };
  assert.deepEqual(validateBoxExtrasRecord(slot, { strict: true }), { ok: true, errors: [] });
  const normalized = normalizeBoxExtras(slot);
  assert.equal(normalized.tableLayout, undefined, 'normalizeBoxExtras drops table fields today (no consumer)');
  assert.equal(normalized.backgroundSize, undefined, 'normalizeBoxExtras drops background tokens today');
  assert.deepEqual(validateBoxExtrasRecord(normalized, { strict: true }), { ok: true, errors: [] });
});

test('M858 mutation teeth: dropping a declaration or canonical check turns the self-check red', () => {
  for (const dropped of ['tableLayout', 'borderCollapse', 'borderSpacing', 'captionSide', 'emptyCells', 'backgroundSize', 'backgroundPosition']) {
    const mutated = validateSideRecordContracts({
      boxExtrasFields: BOX_EXTRAS_FIELDS.filter((f) => f !== dropped),
    });
    assert.equal(mutated.ok, false, `dropping ${dropped} must fail self-check`);
    assert.match(mutated.errors.join(' '), new RegExp(`BOX_EXTRAS_FIELDS must declare ${dropped}`));
  }
  const brokenExtras = validateSideRecordContracts({
    validators: {
      validateBoxExtrasRecord: (record, options) => (record && Object.prototype.hasOwnProperty.call(record, 'tableLayout')
        ? { ok: false, errors: ['injected'] }
        : { ok: true, errors: [] }),
    },
  });
  assert.equal(brokenExtras.ok, false);
  assert.match(brokenExtras.errors.join(' '), /table style and background token/);
  for (const [fnName, pattern] of [
    ['validateTableStyleRecord', /validateTableStyleRecord rejects/],
    ['validateBackgroundSizeRecord', /validateBackgroundSizeRecord rejects/],
    ['validateBackgroundPositionRecord', /validateBackgroundPositionRecord rejects/],
  ]) {
    const broken = validateSideRecordContracts({
      validators: { [fnName]: () => ({ ok: false, errors: ['injected'] }) },
    });
    assert.equal(broken.ok, false, `${fnName} injection must fail self-check`);
    assert.match(broken.errors.join(' '), pattern);
  }
});
