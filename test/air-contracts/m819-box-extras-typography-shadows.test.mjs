// M819 (round 3, P1-1): BOX_EXTRAS_FIELDS must declare the resolver's
// typography trio + shadow slots so validateBoxExtrasRecord(..., {strict})
// accepts every real getBoxExtras output. Keyword tables mirror the
// producer Sets in resolver.mjs (WHITE_SPACE_KEYWORDS / WORD_BREAK_KEYWORDS
// / OVERFLOW_WRAP_KEYWORDS); shadow layers mirror parseShadowList output
// in values.mjs. Mutation teeth: dropping a BOX_EXTRAS_FIELDS entry or a
// per-field check turns the self-check / rejection tests red.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  BOX_EXTRAS_FIELDS,
  OVERFLOW_WRAP_KEYWORDS,
  SHADOW_LAYER_COLOR_FIELDS,
  SHADOW_LAYER_FIELDS,
  WHITE_SPACE_KEYWORDS,
  WORD_BREAK_KEYWORDS,
  validateBoxExtrasRecord,
  validateShadowLayerRecord,
  validateShadowLayersRecord,
} from '../../src/air-contracts/side-records.mjs';
import { validateSideRecordContracts } from '../../src/air-contracts/validate.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseShadowList } from '../../src/air-style/values.mjs';
import { normalizeBoxExtras } from '../air-runtime/oracle/render-plan-oracle.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const VP = { width: 1000, height: 800 };

test('M819 keyword tables mirror the producer vocabularies', () => {
  assert.deepEqual([...WHITE_SPACE_KEYWORDS], ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'break-spaces']);
  assert.deepEqual([...WORD_BREAK_KEYWORDS], ['normal', 'break-all', 'keep-all', 'break-word']);
  assert.deepEqual([...OVERFLOW_WRAP_KEYWORDS], ['normal', 'break-word', 'anywhere']);
  assert.deepEqual([...SHADOW_LAYER_FIELDS], ['offsetX', 'offsetY', 'blur', 'spread', 'color', 'inset']);
  assert.deepEqual([...SHADOW_LAYER_COLOR_FIELDS], ['r', 'g', 'b', 'a']);
  assert.equal(Object.isFrozen(WHITE_SPACE_KEYWORDS), true);
  assert.equal(Object.isFrozen(WORD_BREAK_KEYWORDS), true);
  assert.equal(Object.isFrozen(OVERFLOW_WRAP_KEYWORDS), true);
});

test('M819 BOX_EXTRAS_FIELDS declares the trio and both shadow slots', () => {
  for (const field of ['whiteSpace', 'wordBreak', 'overflowWrap', 'boxShadow', 'textShadow']) {
    assert.ok(BOX_EXTRAS_FIELDS.includes(field), `${field} must be declared`);
  }
});

test('M819 whiteSpace accepts only resolver-normalized keywords (or null/absent)', () => {
  for (const good of WHITE_SPACE_KEYWORDS) {
    assert.equal(validateBoxExtrasRecord({ whiteSpace: good }, { strict: true }).ok, true, `whiteSpace=${good}`);
  }
  assert.equal(validateBoxExtrasRecord({ whiteSpace: null }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  for (const bad of ['potato', 'PRE', 'pre wrap', 'normal ', '', 3, true, []]) {
    const r = validateBoxExtrasRecord({ whiteSpace: bad }, { strict: true });
    assert.equal(r.ok, false, `whiteSpace=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /whiteSpace/);
    assert.equal(validateBoxExtrasRecord({ whiteSpace: bad }).ok, false, `whiteSpace=${JSON.stringify(bad)} must fail non-strict`);
  }
  const bomb = { get whiteSpace() { throw new Error('hostile'); } };
  assert.equal(validateBoxExtrasRecord(bomb, { strict: true }).ok, false, 'throwing getter fails closed');
  assert.equal(validateBoxExtrasRecord(bomb).ok, false);
});

test('M819 wordBreak accepts only resolver-normalized keywords (or null/absent)', () => {
  for (const good of WORD_BREAK_KEYWORDS) {
    assert.equal(validateBoxExtrasRecord({ wordBreak: good }, { strict: true }).ok, true, `wordBreak=${good}`);
  }
  assert.equal(validateBoxExtrasRecord({ wordBreak: null }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  for (const bad of ['bogus', 'BREAK-ALL', 'break_all', '', 0, false, {}]) {
    const r = validateBoxExtrasRecord({ wordBreak: bad }, { strict: true });
    assert.equal(r.ok, false, `wordBreak=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /wordBreak/);
    assert.equal(validateBoxExtrasRecord({ wordBreak: bad }).ok, false, `wordBreak=${JSON.stringify(bad)} must fail non-strict`);
  }
  const bomb = { get wordBreak() { throw new Error('hostile'); } };
  assert.equal(validateBoxExtrasRecord(bomb, { strict: true }).ok, false, 'throwing getter fails closed');
  assert.equal(validateBoxExtrasRecord(bomb).ok, false);
});

test('M819 overflowWrap accepts only resolver-normalized keywords (or null/absent)', () => {
  for (const good of OVERFLOW_WRAP_KEYWORDS) {
    assert.equal(validateBoxExtrasRecord({ overflowWrap: good }, { strict: true }).ok, true, `overflowWrap=${good}`);
  }
  assert.equal(validateBoxExtrasRecord({ overflowWrap: null }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  for (const bad of ['nope', 'ANYWHERE', 'break word', '', 42, null === null ? ['anywhere'] : 'x']) {
    const r = validateBoxExtrasRecord({ overflowWrap: bad }, { strict: true });
    assert.equal(r.ok, false, `overflowWrap=${JSON.stringify(bad)} must fail`);
    assert.match(r.errors.join(' '), /overflowWrap/);
    assert.equal(validateBoxExtrasRecord({ overflowWrap: bad }).ok, false, `overflowWrap=${JSON.stringify(bad)} must fail non-strict`);
  }
  const bomb = { get overflowWrap() { throw new Error('hostile'); } };
  assert.equal(validateBoxExtrasRecord(bomb, { strict: true }).ok, false, 'throwing getter fails closed');
  assert.equal(validateBoxExtrasRecord(bomb).ok, false);
});

test('M819 boxShadow/textShadow accept parseShadowList layers (or null/absent)', () => {
  const color = { r: 0, g: 0, b: 0, a: 1 };
  const layers = [
    { offsetX: 2, offsetY: 3, blur: 4, spread: 0, color, inset: false },
    { offsetX: -1, offsetY: -2, blur: 0, spread: 5, color: { r: 1, g: 0, b: 0, a: 0.5 }, inset: true },
  ];
  assert.equal(validateBoxExtrasRecord({ boxShadow: layers }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ textShadow: layers }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ boxShadow: [], textShadow: [] }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ boxShadow: null, textShadow: null }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({}).ok, true);
  // Producer parity: real parseShadowList output validates on both slots.
  const parsed = parseShadowList('2px 3px 4px rgba(0,0,0,.5), inset -1px -2px 0 5px red', { currentColor: { r: 0, g: 0, b: 0, a: 1 } });
  assert.equal(validateBoxExtrasRecord({ boxShadow: parsed }, { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord({ textShadow: parsed }, { strict: true }).ok, true);
  assert.equal(validateShadowLayerRecord(parsed[1], { strict: true }).ok, true);
  assert.equal(validateShadowLayersRecord(parsed, { strict: true }).ok, true);
  assert.equal(validateShadowLayersRecord(null).ok, true);
  assert.equal(validateShadowLayerRecord(null).ok, true);
});

test('M819 shadow layers reject malformed geometry, color, inset and shape', () => {
  const good = { offsetX: 2, offsetY: 3, blur: 4, spread: 0, color: { r: 0, g: 0, b: 0, a: 1 }, inset: false };
  const badLayers = [
    [{ ...good, offsetX: '2' }],
    [{ ...good, offsetY: NaN }],
    [{ ...good, blur: -1 }],
    [{ ...good, blur: Infinity }],
    [{ ...good, spread: '0' }],
    [{ ...good, color: { r: 2, g: 0, b: 0, a: 1 } }],
    [{ ...good, color: { r: 0, g: 0, b: 0, a: -0.5 } }],
    [{ ...good, color: [0, 0, 0, 1] }],
    [{ ...good, color: 'red' }],
    [{ ...good, inset: 'yes' }],
    [null],
    ['2px 3px red'],
  ];
  for (const bad of badLayers) {
    for (const field of ['boxShadow', 'textShadow']) {
      const r = validateBoxExtrasRecord({ [field]: bad }, { strict: true });
      assert.equal(r.ok, false, `${field}=${JSON.stringify(bad)} must fail strict`);
      assert.match(r.errors.join(' '), new RegExp(field));
      assert.equal(validateBoxExtrasRecord({ [field]: bad }).ok, false, `${field} must fail non-strict too`);
    }
  }
  // Non-strict tolerates unknown layer fields (closed shape is strict-only).
  assert.equal(validateBoxExtrasRecord({ boxShadow: [{ ...good, extra: 1 }] }).ok, true, 'non-strict tolerates unknown layer fields');
  // Non-array values fail on both slots.
  for (const field of ['boxShadow', 'textShadow']) {
    assert.equal(validateBoxExtrasRecord({ [field]: {} }).ok, false, `${field} object must fail`);
    assert.equal(validateBoxExtrasRecord({ [field]: '2px 3px red' }).ok, false, `${field} string must fail`);
  }
  // Throwing getters fail closed, never throw.
  const bombLayer = { ...good, get offsetX() { throw new Error('hostile'); } };
  assert.equal(validateBoxExtrasRecord({ boxShadow: [bombLayer] }).ok, false, 'throwing layer getter fails closed');
  const bomb = { get boxShadow() { throw new Error('hostile'); } };
  assert.equal(validateBoxExtrasRecord(bomb, { strict: true }).ok, false, 'throwing getter fails closed');
});

test('M819 real resolver getBoxExtras with shadows and trio validates in strict mode', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.sh', declarations: { boxShadow: '2px 3px 4px rgba(0,0,0,.5), inset -1px -2px 0 5px red', textShadow: '0 1px currentColor, 1px 2px 3px blue', whiteSpace: 'break-spaces', wordBreak: 'keep-all', wordWrap: 'anywhere', color: 'rgb(10,20,30)' } },
    { selector: '.bs', declarations: { boxShadow: '1px 1px black' } },
    { selector: '.ts', declarations: { textShadow: '1px 1px 2px blue' } },
    { selector: '.ty', declarations: { whiteSpace: 'pre-wrap', wordBreak: 'break-all', overflowWrap: 'break-word' } },
    { selector: '.def', declarations: { objectFit: 'cover' } },
    { selector: '.pre', declarations: {} },
  ]);
  const sh = el('div', { className: 'sh' });
  const bs = el('div', { className: 'bs' });
  const ts = el('div', { className: 'ts' });
  const ty = el('div', { className: 'ty' });
  const def = el('div', { className: 'def' });
  const pre = el('pre', { className: 'pre' });
  r.resolveTree(doc([sh, bs, ts, ty, def, pre]), { viewport: VP });

  for (const [node, label] of [[sh, 'both shadows + trio'], [bs, 'boxShadow only'], [ts, 'textShadow only'], [ty, 'trio only'], [def, 'defaults'], [pre, 'UA pre']]) {
    const extras = r.getBoxExtras(node);
    assert.ok(extras, `${label} must carry a record`);
    assert.deepEqual(validateBoxExtrasRecord(extras, { strict: true }), { ok: true, errors: [] }, label);
    const normalized = normalizeBoxExtras(extras);
    assert.deepEqual(validateBoxExtrasRecord(normalized, { strict: true }), { ok: true, errors: [] }, `${label} normalized`);
  }
});

test('M819 mutation teeth: dropping a declaration or canonical check turns the self-check red', () => {
  const mutated = validateSideRecordContracts({
    boxExtrasFields: BOX_EXTRAS_FIELDS.filter((f) => f !== 'whiteSpace'),
  });
  assert.equal(mutated.ok, false);
  assert.match(mutated.errors.join(' '), /BOX_EXTRAS_FIELDS must declare whiteSpace/);

  const broken = validateSideRecordContracts({
    validators: {
      validateBoxExtrasRecord: (record, options) => (record && Object.prototype.hasOwnProperty.call(record, 'whiteSpace')
        ? { ok: false, errors: ['injected'] }
        : { ok: true, errors: [] }),
    },
  });
  assert.equal(broken.ok, false);
  assert.match(broken.errors.join(' '), /typography keywords/);
});
