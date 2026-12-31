// M804: shallow BoxExtras value validators (objectFit / objectPosition /
// filter / backdropFilter / fontVariantNumeric). M752/M775 left these five
// declared-but-unchecked; the producer (resolver getBoxExtras /
// normalizeBoxExtras) rejects/escalates them upstream, so garbage passing
// strict validation was a contract gap, not tolerance. Parity pins below
// run the real air-style parsers and the real resolver/normalizer outputs
// through the contract in strict mode; the rejection matrices mirror the
// producer grammars (OBJECT_FIT_KEYWORDS, parseObjectPosition,
// parseFilterList, parseFontVariantNumeric). Mutation teeth: dropping a
// shallow check turns the rejection tests red; dropping a BOX_EXTRAS_FIELDS
// entry or a canonical self-check turns the self-check test red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import * as air from '../../src/air-contracts/index.mjs';
import {
  BOX_EXTRAS_FIELDS,
  FONT_VARIANT_NUMERIC_KEYWORDS,
  OBJECT_FIT_KEYWORDS,
  validateBoxExtrasRecord,
  validateFilterChainRecord,
  validateFilterFunctionRecord,
  validateFontVariantNumericRecord,
  validateObjectFitRecord,
  validateObjectPositionRecord,
} from '../../src/air-contracts/side-records.mjs';
import { validateSideRecordContracts } from '../../src/air-contracts/validate.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { normalizeBoxExtras } from '../../src/air-runtime/render-plan-style.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => adapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
const parseFilterList = (text, options) => adapter.parseFilterList(text, options);
const parseObjectPosition = (text, options) => adapter.parseObjectPosition(text, options);

const VP = { width: 1000, height: 800 };
const FILTER_CTX = {
  currentColor: { r: 0, g: 0, b: 0, a: 1 },
  lengthCtx: { parentFontSize: 16, rootFontSize: 16, viewport: VP, percentBase: 1000 },
};

test('M804 keyword tables mirror the producer vocabularies', () => {
  assert.deepEqual([...OBJECT_FIT_KEYWORDS], ['fill', 'contain', 'cover', 'none', 'scale-down']);
  assert.deepEqual([...FONT_VARIANT_NUMERIC_KEYWORDS], [
    'normal', 'lining-nums', 'oldstyle-nums', 'proportional-nums', 'tabular-nums',
    'diagonal-fractions', 'stacked-fractions', 'ordinal', 'slashed-zero',
  ]);
  assert.equal(Object.isFrozen(OBJECT_FIT_KEYWORDS), true);
  assert.equal(Object.isFrozen(FONT_VARIANT_NUMERIC_KEYWORDS), true);
});

test('M804 objectFit accepts only resolver-normalized keywords (or null/absent)', () => {
  for (const good of OBJECT_FIT_KEYWORDS) {
    assert.equal(validateObjectFitRecord(good, { strict: true }).ok, true, `objectFit=${good}`);
    assert.equal(validateBoxExtrasRecord({ objectFit: good }, { strict: true }).ok, true, `boxExtras.objectFit=${good}`);
  }
  assert.equal(validateObjectFitRecord(null).ok, true, 'normalizeBoxExtras emits null for invalid input');
  assert.equal(validateObjectFitRecord(undefined).ok, true);
  assert.equal(validateBoxExtrasRecord({ objectFit: null }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  // raw CSS input is normalized by the resolver first; the tolerant
  // render-plan aliases ('scaledown', case/space-padded) are not BoxExtras
  // output shapes either.
  for (const bad of ['potato', 'COVER', ' cover ', 'cover contain', 'scaledown', 'fill ', '']) {
    const r = validateBoxExtrasRecord({ objectFit: bad }, { strict: true });
    assert.equal(r.ok, false, `objectFit=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /objectFit/);
    assert.equal(validateObjectFitRecord(bad).ok, false);
  }
  for (const bad of [42, true, {}, ['cover']]) {
    assert.equal(validateBoxExtrasRecord({ objectFit: bad }).ok, false, `objectFit=${JSON.stringify(bad)} must fail`);
  }
  const bomb = {};
  Object.defineProperty(bomb, 'objectFit', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateBoxExtrasRecord(bomb, { strict: true }).ok, false, 'throwing getter fails closed');
  assert.equal(validateObjectFitRecord(new Map()).ok, false);
});

test('M804 objectPosition accepts canonical parseObjectPosition output and rejects pre-normalization input', () => {
  const inputs = [
    'left', 'top', 'center', 'left top', 'top left', 'right bottom', 'bottom right',
    '10px', '10px 20%', '50% 50%', '10px top', 'center left', 'left center',
    'center center', '-10px 5px', 'calc(100% - 10px) 50%', '10PX 20px', '.5em',
    'min(10px, 50%) center', '0', '0 0', 'left 10px',
    'calc(100%  -  10px) 50%', 'clamp(1px,  2px, 3px) top',
    'calc(100% - 10px) calc(50%  +  5px)', 'min(10px,  50%) center',
    'calc(100%\t-\t10px) 50%',
  ];
  for (const css of inputs) {
    const canonical = parseObjectPosition(css);
    assert.ok(canonical, `producer must parse ${css}`);
    assert.equal(validateObjectPositionRecord(canonical, { strict: true }).ok, true, `${css} -> ${canonical}`);
    assert.equal(validateBoxExtrasRecord({ objectPosition: canonical }, { strict: true }).ok, true, css);
  }
  assert.equal(validateObjectPositionRecord(null).ok, true);
  assert.equal(validateObjectPositionRecord(undefined).ok, true);
  assert.equal(validateBoxExtrasRecord({ objectPosition: null }, { strict: true }).ok, true);
  // pre-normalization / non-canonical inputs the producer output never takes:
  // single component (producer appends ' center' / prepends 'center '),
  // vertical-first swap ('top left' -> 'left top'), padding, wrong axis, junk.
  for (const bad of [
    'left', 'top', '10px', 'top left', 'bottom right', 'center left', ' left top',
    'left top ', 'left  top', 'left right', 'top bottom', 'top 10px', 'bogus here',
    '', ' ', 'left top center', 'left 10px top', 'calc(garbage() center',
  ]) {
    const r = validateBoxExtrasRecord({ objectPosition: bad }, { strict: true });
    assert.equal(r.ok, false, `objectPosition=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /objectPosition/);
  }
  for (const bad of [42, true, {}, ['left', 'top']]) {
    assert.equal(validateBoxExtrasRecord({ objectPosition: bad }).ok, false, `objectPosition=${JSON.stringify(bad)} must fail`);
  }
  const bomb = {};
  Object.defineProperty(bomb, 'objectPosition', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateBoxExtrasRecord(bomb).ok, false);
});

test('M804 filter chains accept real parseFilterList output and reject malformed entries', () => {
  const cssForms = [
    'blur(2px)', 'blur()', 'blur(1em)', 'blur(calc(2px + 1px))',
    'brightness(2)', 'brightness(150%)', 'contrast(0)', 'grayscale(2)',
    'invert(0.5)', 'opacity(50%)', 'saturate(3)', 'sepia(120%)',
    'hue-rotate(90deg)', 'hue-rotate(-1turn)',
    'url(a.svg)', 'url("a b.svg")',
    'drop-shadow(1px 2px)', 'drop-shadow(1px 2px 3px rgba(0,0,0,0.5))', 'drop-shadow(red 1px 2px)',
    'blur(2px) brightness(1.1) grayscale(1)', 'none',
  ];
  for (const css of cssForms) {
    const parsed = parseFilterList(css, FILTER_CTX);
    assert.ok(parsed, `producer must parse ${css}`);
    assert.deepEqual(validateFilterChainRecord(parsed, { strict: true }), { ok: true, errors: [] }, css);
    assert.equal(validateBoxExtrasRecord({ filter: parsed }, { strict: true }).ok, true, css);
    assert.equal(validateBoxExtrasRecord({ backdropFilter: parsed }, { strict: true }).ok, true, css);
  }
  assert.equal(validateFilterChainRecord([]).ok, true, 'none/unset producer form is []');
  assert.equal(validateFilterChainRecord(null).ok, true);
  assert.equal(validateBoxExtrasRecord({ filter: null }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ backdropFilter: null }, { strict: true }).ok, true);

  const rejections = [
    [{ filter: 'blur(2px)' }, /boxExtras\.filter/],
    [{ filter: [{ type: 'blur', value: -5 }] }, /blur/],
    [{ filter: [{ type: 'blur', value: NaN }] }, /finite number/],
    [{ filter: [{ type: 'blur' }] }, /value/],
    [{ filter: [{ type: 'bogus', value: 1 }] }, /type/],
    [{ filter: [{ type: 'grayscale', value: 7 }] }, /clamped/],
    [{ filter: [{ type: 'opacity', value: 1.5 }] }, /clamped/],
    [{ filter: [{ type: 'brightness', value: -1 }] }, /non-negative/],
    [{ filter: [{ type: 'hue-rotate', value: '90' }] }, /finite number/],
    [{ filter: [{ type: 'url', url: '' }] }, /url/],
    [{ filter: [{ type: 'url' }] }, /url/],
    [{ filter: [{ type: 'drop-shadow', offsetX: 1 }] }, /offsetY/],
    [{ filter: [{ type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: -1, color: { r: 0, g: 0, b: 0, a: 1 } }] }, /blur/],
    [{ filter: [{ type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 0, color: { r: 2, g: 0, b: 0, a: 1 } }] }, /color/],
    [{ filter: [{ type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 0, color: null }] }, /color/],
    [{ filter: [42] }, /filter\[0\]/],
    [{ filter: [null] }, /filter\[0\]/],
    [{ backdropFilter: [{ type: 'blur', value: -1 }] }, /backdropFilter/],
  ];
  for (const [record, pattern] of rejections) {
    const r = validateBoxExtrasRecord(record, { strict: true });
    assert.equal(r.ok, false, `${JSON.stringify(record)} must fail`);
    assert.match(r.errors.join(' '), pattern);
  }
  // hue-rotate accepts any finite angle (negative included — degrees, not a radius)
  assert.equal(validateFilterChainRecord([{ type: 'hue-rotate', value: -90 }]).ok, true);
  // unclamped adjustments accept values above 1 (producer leaves them)
  assert.equal(validateFilterChainRecord([{ type: 'brightness', value: 2 }, { type: 'saturate', value: 3 }]).ok, true);
  // strict closes entry shapes; non-strict tolerates unknown entry fields
  const withExtra = { filter: [{ type: 'blur', value: 2, bogus: 1 }] };
  assert.equal(validateBoxExtrasRecord(withExtra).ok, true, 'non-strict tolerates unknown entry fields');
  assert.equal(validateBoxExtrasRecord(withExtra, { strict: true }).ok, false, 'strict rejects undeclared entry fields');
  // hostile entries fail closed, never throw
  const bomb = { type: 'blur' };
  Object.defineProperty(bomb, 'value', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateFilterChainRecord([bomb]).ok, false);
  const bombList = [{ type: 'blur', value: 1 }];
  Object.defineProperty(bombList, '0', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateFilterChainRecord(bombList).ok, false);
  assert.equal(validateFilterChainRecord(new Map()).ok, false);
  assert.equal(validateFilterFunctionRecord({ type: 'blur', value: 2 }, { strict: true }).ok, true);
  assert.equal(validateFilterFunctionRecord(null).ok, true);
  assert.equal(validateFilterFunctionRecord({ type: 'nope' }).ok, false);
});

test('M804 fontVariantNumeric accepts validated keyword arrays and rejects raw/conflicting forms', () => {
  for (const good of [['normal'], ['tabular-nums'], ['tabular-nums', 'lining-nums'], ['ordinal', 'slashed-zero'], ['proportional-nums', 'diagonal-fractions']]) {
    assert.equal(validateFontVariantNumericRecord(good, { strict: true }).ok, true, good.join(' '));
    assert.equal(validateBoxExtrasRecord({ fontVariantNumeric: good }, { strict: true }).ok, true);
  }
  assert.equal(validateFontVariantNumericRecord(null).ok, true, 'normalizeBoxExtras emits null for non-array input');
  assert.equal(validateFontVariantNumericRecord(undefined).ok, true);
  assert.equal(validateBoxExtrasRecord({ fontVariantNumeric: null }, { strict: true }).ok, true);
  // raw CSS string form is not the producer output (parseFontVariantNumeric
  // returns an array); normalizeBoxExtras nulls non-arrays.
  assert.equal(validateBoxExtrasRecord({ fontVariantNumeric: 'tabular-nums' }).ok, false);
  for (const bad of [
    ['bogus'], [42], ['TABULAR-NUMS'], [' tabular-nums'], ['tabular-nums '],
    ['normal', 'tabular-nums'], ['tabular-nums', 'tabular-nums'],
    ['lining-nums', 'oldstyle-nums'], ['proportional-nums', 'tabular-nums'],
    ['diagonal-fractions', 'stacked-fractions'], [], [null],
  ]) {
    const r = validateBoxExtrasRecord({ fontVariantNumeric: bad }, { strict: true });
    assert.equal(r.ok, false, `fontVariantNumeric=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /fontVariantNumeric/);
  }
  const bomb = {};
  Object.defineProperty(bomb, 'fontVariantNumeric', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateBoxExtrasRecord(bomb).ok, false);
  const bombItem = ['ordinal'];
  Object.defineProperty(bombItem, '0', { enumerable: true, get() { throw new Error('boom'); } });
  assert.equal(validateFontVariantNumericRecord(bombItem).ok, false);
  assert.equal(validateFontVariantNumericRecord(new Map()).ok, false);
});

test('M804 real kernel computedBox and normalizeBoxExtras outputs validate in strict mode', () => {
  const declarationsList = [
    { 'object-fit': 'cover' },
    { 'object-fit': 'potato' },
    { 'object-position': 'left top' },
    { 'object-position': 'top left' },
    { 'object-position': 'calc(100% - 10px) 50%' },
    { 'object-position': 'calc(100%  -  10px) 50%' },
    { 'object-position': 'clamp(1px,  2px, 3px) top' },
    { 'object-position': 'calc(100% - 10px) calc(50%  +  5px)' },
    { filter: 'blur(2px) brightness(150%) grayscale(1)' },
    { filter: 'url("a.svg") drop-shadow(1px 2px 3px red) hue-rotate(-90deg)' },
    { 'backdrop-filter': 'blur(3px) blur(4px)' },
    { filter: 'none' },
    { 'font-variant-numeric': 'tabular-nums lining-nums' },
    { 'font-variant-numeric': 'lining-nums oldstyle-nums' },
    { 'font-variant-numeric': 'TABULAR-NUMS' },
    { 'font-style': 'italic' },
  ];
  for (const declarations of declarationsList) {
    const node = el('div', { className: 'x' });
    const h = createKernelTestHarness([{ selector: '.x', declarations }]);
    try {
      const res = h.resolveTree(doc([node]), { viewport: VP });
      assert.equal(res.nodeErrors.length, 0, `kernel resolves ${JSON.stringify(declarations)}`);
      const box = h.getComputedBox(node);
      assert.ok(box, `kernel emits a computed box for ${JSON.stringify(declarations)}`);
      const raw = {
        objectFit: box.objectFit,
        objectPosition: box.objectPosition,
        clipPath: box.clipPath,
        filter: box.filter,
        backdropFilter: box.backdropFilter,
        fontVariantNumeric: box.fontVariantNumeric,
        fontStyle: box.fontStyle,
      };
      assert.deepEqual(validateBoxExtrasRecord(raw, { strict: true }), { ok: true, errors: [] }, JSON.stringify(declarations));
      assert.deepEqual(validateBoxExtrasRecord(normalizeBoxExtras(raw), { strict: true }), { ok: true, errors: [] }, `normalized ${JSON.stringify(declarations)}`);
    } finally {
      h.dispose();
    }
  }
});

test('M804 self-check pins shallow declarations and canonical shapes', () => {
  for (const field of ['objectFit', 'objectPosition', 'filter', 'backdropFilter', 'fontVariantNumeric']) {
    assert.ok(BOX_EXTRAS_FIELDS.includes(field), `${field} must be declared`);
    const mutated = validateSideRecordContracts({
      boxExtrasFields: BOX_EXTRAS_FIELDS.filter((f) => f !== field),
    });
    assert.equal(mutated.ok, false, `dropping ${field} must fail the self-check`);
    assert.match(mutated.errors.join(' '), new RegExp(`BOX_EXTRAS_FIELDS must declare ${field}`));
  }
  const injected = validateSideRecordContracts({
    validators: { validateObjectFitRecord: () => ({ ok: false, errors: ['injected'] }) },
  });
  assert.equal(injected.ok, false);
  assert.match(injected.errors.join(' '), /validateObjectFitRecord/);
  const injectedBox = validateSideRecordContracts({
    validators: { validateBoxExtrasRecord: () => ({ ok: false, errors: ['injected'] }) },
  });
  assert.equal(injectedBox.ok, false);
  assert.match(injectedBox.errors.join(' '), /object-fit\/filter\/font-variant/);
  assert.equal(validateSideRecordContracts().ok, true);
  assert.equal(air.validateAllContracts().ok, true);
  assert.equal(typeof air.validateObjectFitRecord, 'function');
  assert.equal(typeof air.validateObjectPositionRecord, 'function');
  assert.equal(typeof air.validateFilterFunctionRecord, 'function');
  assert.equal(typeof air.validateFilterChainRecord, 'function');
  assert.equal(typeof air.validateFontVariantNumericRecord, 'function');
});
