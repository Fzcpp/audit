// M858 + M240: table style side table (tableLayout / borderCollapse /
// borderSpacing / captionSide / emptyCells) and background size/position
// token validators, mirroring the real producers:
// - air-vnode inline core adapter (`validateLonghand` over the Rust
//   `air_style_inline_validate_longhand` longhand grammar) + the
//   CSSStyleDeclaration longhand store (author strings kept verbatim);
// - air-style value-core adapter (kernel parseLength grammar) for length tokens.
// M240 retires the seven names from BOX_EXTRAS_FIELDS: the table record is
// validated through validateTableStyleRecord (resolver getTableStyle / v2
// tableStyles row), the background tokens through validateBackgroundSizeRecord
// / validateBackgroundPositionRecord (per-layer backgroundLayers row), strict
// BoxExtras validation rejects all seven as unknown retired fields, and
// normalizeBoxExtras never emits them. Mutation teeth: re-declaring a retired
// name, dropping a per-field check or a canonical check turns the self-check /
// rejection tests red; dropping the CSSStyleDeclaration parity pins turns the
// producer test red.
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  BACKGROUND_POSITION_KEYWORDS,
  BACKGROUND_SIZE_KEYWORDS,
  BORDER_COLLAPSE_KEYWORDS,
  BOX_EXTRAS_FIELDS,
  CAPTION_SIDE_KEYWORDS,
  EMPTY_CELLS_KEYWORDS,
  RETIRED_BOX_EXTRAS_FIELDS,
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
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { normalizeBoxExtras } from '../../src/air-runtime/render-plan-style.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const VP = { width: 1000, height: 800 };
const RETIRED_SEVEN = ['tableLayout', 'borderCollapse', 'borderSpacing', 'captionSide', 'emptyCells', 'backgroundSize', 'backgroundPosition'];

const priorInlineProvider = getInlineCoreAdapterProvider();
const priorValueCoreProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))))),
  {},
);
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const valueCoreAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const parseLength = (text, options) => valueCoreAdapter.parseLength(text, options);

before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
afterEach(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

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

test('M240 retired table/background tokens leave BOX_EXTRAS_FIELDS and fail strict BoxExtras validation', () => {
  for (const field of RETIRED_SEVEN) {
    assert.equal(BOX_EXTRAS_FIELDS.includes(field), false, `${field} must not be a BoxExtras field`);
    assert.equal(RETIRED_BOX_EXTRAS_FIELDS.includes(field), true, `${field} must be listed as retired`);
    const r = validateBoxExtrasRecord({ [field]: 'fixed' }, { strict: true });
    assert.equal(r.ok, false, `${field} on BoxExtras must fail strict validation`);
    assert.match(r.errors.join(' '), new RegExp(`${field} is not a declared field`));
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
      assert.equal(validateTableStyleRecord({ [field]: good }, { strict: true }).ok, true, `tableStyle.${field}=${good}`);
    }
    assert.equal(validateTableStyleRecord({ [field]: null }, { strict: true }).ok, true, `${field}=null`);
    assert.equal(validateTableStyleRecord({}).ok, true, `${field} absent`);
    for (const bad of ['bogus', 'FIXED', 'Auto', '', ' fixed', 0, true, [], {}]) {
      const r = validateTableStyleRecord({ [field]: bad }, { strict: true });
      assert.equal(r.ok, false, `tableStyle.${field}=${JSON.stringify(bad)} must fail`);
      assert.match(r.errors.join(' '), new RegExp(field));
      assert.equal(validateTableStyleRecord({ [field]: bad }).ok, false, `tableStyle.${field} must fail non-strict`);
      assert.equal(validateBoxExtrasRecord({ [field]: bad }, { strict: true }).ok, false, `${field} on BoxExtras stays rejected (retired)`);
    }
    const bomb = { get [field]() { throw new Error('hostile'); } };
    assert.throws(() => validateTableStyleRecord(bomb), /hostile/, `tableStyle.${field} throwing getter throws`);
    assert.equal(validateBoxExtrasRecord(bomb, { strict: true }).ok, false, `${field} on BoxExtras retired field stays rejected`);
  }
  assert.equal(validateTableStyleRecord({ captionSide: 'left' }).ok, false, 'captionSide left/right are field-mapper values, not the M823 subset');
  assert.equal(validateTableStyleRecord({ emptyCells: 'hidden' }).ok, false, 'emptyCells uses show|hide, not visibility keywords');
});

test('M858 borderSpacing accepts one or two non-negative length tokens only', () => {
  for (const good of ['0', '0px', '2px', '2px 4px', '1.5em', '10PX', 'calc(2px + 3px)', 'calc(2px + 3px) 4px']) {
    assert.equal(validateTableStyleRecord({ borderSpacing: good }, { strict: true }).ok, true, `tableStyle.borderSpacing=${good}`);
  }
  assert.equal(validateTableStyleRecord({ borderSpacing: null }, { strict: true }).ok, true);
  assert.equal(validateTableStyleRecord({}).ok, true);
  for (const bad of ['-2px', '-0.5px', '50%', '10%', 'auto', 'auto auto', '1px 2px 3px', 'bogus', '10deg', '10', '', '  ', 'calc(100% - 10px)', 'calc(-2px)', 2, ['2px'], {}]) {
    const r = validateTableStyleRecord({ borderSpacing: bad }, { strict: true });
    assert.equal(r.ok, false, `borderSpacing=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /borderSpacing/);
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
    assert.equal(validateBackgroundSizeRecord(good, { strict: true }).ok, true, `backgroundSize=${good}`);
  }
  assert.equal(validateBackgroundSizeRecord(null).ok, true);
  assert.equal(validateBackgroundSizeRecord(undefined).ok, true);
  for (const bad of ['cover contain', 'contain cover', 'cover 100px', 'bogus', 'COVER', 'Cover', '', ' ', '100px 50% 10px', 'auto auto auto', '10deg', 'none', ',', '100px,', ',100px', 100, ['cover'], {}]) {
    const r = validateBackgroundSizeRecord(bad, { strict: true });
    assert.equal(r.ok, false, `backgroundSize=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /backgroundSize/);
  }
  const bomb = { get backgroundSize() { throw new Error('hostile'); } };
  assert.equal(validateBackgroundSizeRecord(bomb).ok, false);
  assert.equal(validateBoxExtrasRecord(bomb, { strict: true }).ok, false, 'retired getter field stays rejected');
});

test('M858 backgroundPosition validates per-layer position tokens including 4-value form', () => {
  for (const good of ['left', 'center', 'top', '10px', '50%', 'center top', 'left top', '10px 20%', 'right 10px bottom 20px', 'left 10px top', 'calc(100% - 10px) center', 'center top, right bottom', 'left, 10px 20px']) {
    assert.equal(validateBackgroundPositionRecord(good, { strict: true }).ok, true, `backgroundPosition=${good}`);
  }
  assert.equal(validateBackgroundPositionRecord(null).ok, true);
  for (const bad of ['auto', 'auto auto', 'cover', 'bogus junk', '', ' ', 'left right top bottom center', '10deg', 'none', ',', 'left,', 0, ['left'], {}]) {
    const r = validateBackgroundPositionRecord(bad, { strict: true });
    assert.equal(r.ok, false, `backgroundPosition=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /backgroundPosition/);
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
  assert.equal(validateBoxExtrasRecord(full, { strict: true }).ok, false, 'the table record is not a BoxExtras shape (M240)');
});

test('M858 real CSSStyleDeclaration longhand values validate on their side records (producer parity)', () => {
  // The real producer of these strings today is air-vnode: the kernel
  // grammar accepts the value and the declaration block stores it verbatim.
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
  for (const [prop, value, validate] of [
    ['backgroundSize', 'cover', validateBackgroundSizeRecord], ['backgroundSize', '100px 50%', validateBackgroundSizeRecord],
    ['backgroundSize', 'calc(100% - 10px) auto', validateBackgroundSizeRecord],
    ['backgroundPosition', 'center top', validateBackgroundPositionRecord], ['backgroundPosition', 'right 10px bottom 20px', validateBackgroundPositionRecord],
    ['borderSpacing', '2px 4px', (v) => validateTableStyleRecord({ borderSpacing: v })],
    ['tableLayout', 'fixed', (v) => validateTableStyleRecord({ tableLayout: v })],
    ['borderCollapse', 'collapse', (v) => validateTableStyleRecord({ borderCollapse: v })],
    ['captionSide', 'bottom', (v) => validateTableStyleRecord({ captionSide: v })],
    ['emptyCells', 'hide', (v) => validateTableStyleRecord({ emptyCells: v })],
  ]) {
    assert.equal(inlineAdapter.validateLonghand(prop, value), true, `kernel grammar accepts ${prop}=${value}`);
    assert.equal(validate(value, { strict: true }).ok, true, `contract accepts ${prop}=${value}`);
    assert.equal(validateBoxExtrasRecord({ [prop]: value }, { strict: true }).ok, false, `BoxExtras rejects retired ${prop}`);
  }
  // Kernel dynamic pass-through values stay valid contract tokens here too
  // (calc forms above); kernel-rejected garbage stays rejected.
  for (const bad of ['cover contain', 'auto auto']) {
    assert.equal(inlineAdapter.validateLonghand('backgroundSize', bad), bad === 'auto auto');
  }
  assert.equal(validateBackgroundSizeRecord('cover contain').ok, false);
  assert.equal(validateBackgroundPositionRecord('auto auto').ok, false);
});

test('M858 real kernel records stay strict-valid and normalize channel drops the seven fields', () => {
  const r = createKernelTestHarness([
    { selector: '.t', declarations: { display: 'table', tableLayout: 'fixed', borderCollapse: 'collapse', borderSpacing: '2px 4px', captionSide: 'bottom', emptyCells: 'hide', backgroundSize: 'cover', backgroundPosition: 'center top', backgroundImage: 'url(a.png)' } },
    { selector: '.plain', declarations: { backgroundImage: 'url(a.png)' } },
  ]);
  try {
    const t = el('table', { className: 't' });
    const plain = el('div', { className: 'plain' });
    const res = r.resolveTree(doc([t, plain]), { viewport: VP });
    assert.equal(res.nodeErrors.length, 0, 'kernel resolves table/background declarations');
    // The kernel computed box carries neither the seven retired tokens nor a
    // BoxExtras record: the table record rides getTableStyle and the background
    // layers ride getBackgroundLayers instead.
    const computedT = r.getComputedBox(t);
    assert.equal(computedT.backgroundLayers.length, 1);
    assert.equal(computedT.backgroundLayers[0].type, 'url');
    assert.deepEqual(r.getBackgroundLayers(t), [{ type: 'url', url: 'a.png' }]);
    assert.deepEqual(validateBoxExtrasRecord({ backgroundLayers: r.getBackgroundLayers(t) }, { strict: true }), { ok: true, errors: [] });
    const computedPlain = r.getComputedBox(plain);
    assert.deepEqual(validateBoxExtrasRecord({ backgroundLayers: computedPlain.backgroundLayers }, { strict: true }), { ok: true, errors: [] });
    const tableRecord = r.getTableStyle(t);
    assert.ok(tableRecord && tableRecord.tableLayout === 'fixed', 'kernel getTableStyle delivers the table record');
    assert.deepEqual(validateTableStyleRecord(tableRecord, { strict: true }), { ok: true, errors: [] });
    // A legacy BoxExtras record carrying the author values fails strict validation,
    // and normalizeBoxExtras (air-runtime) drops all seven without emitting them.
    const slot = { tableLayout: 'fixed', borderCollapse: 'collapse', borderSpacing: '2px 4px', captionSide: 'bottom', emptyCells: 'hide', backgroundSize: 'cover', backgroundPosition: 'center top' };
    assert.equal(validateBoxExtrasRecord(slot, { strict: true }).ok, false, 'retired slot record fails strict validation');
    const normalized = normalizeBoxExtras(slot);
    for (const field of RETIRED_SEVEN) {
      assert.equal(normalized[field], undefined, `normalizeBoxExtras drops retired ${field}`);
    }
    assert.deepEqual(validateBoxExtrasRecord(normalized, { strict: true }), { ok: true, errors: [] });
  } finally {
    r.dispose();
  }
});

test('M858 mutation teeth: re-declaring a retired field or breaking a canonical check turns the self-check red', () => {
  for (const retired of RETIRED_SEVEN) {
    const mutated = validateSideRecordContracts({
      boxExtrasFields: [...BOX_EXTRAS_FIELDS, retired],
    });
    assert.equal(mutated.ok, false, `re-declaring ${retired} must fail self-check`);
    assert.match(mutated.errors.join(' '), new RegExp(`BOX_EXTRAS_FIELDS must not declare retired ${retired}`));
  }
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
  const acceptsEverything = validateSideRecordContracts({
    validators: { validateBoxExtrasRecord: () => ({ ok: true, errors: [] }) },
  });
  assert.equal(acceptsEverything.ok, false, 'an accept-all BoxExtras validator must fail the self-check');
  assert.match(acceptsEverything.errors.join(' '), /validateBoxExtrasRecord/);
});
