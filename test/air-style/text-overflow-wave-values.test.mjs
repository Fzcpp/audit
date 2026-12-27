import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TEXT_OVERFLOW_CLIP,
  TEXT_OVERFLOW_ELLIPSIS,
  TEXT_OVERFLOW_INITIAL,
  TEXT_OVERFLOW_KEYWORDS,
  TEXT_OVERFLOW_PROPS,
  isValidSideTableTextOverflowValue,
  isValidTextOverflow,
  isValidTextOverflowValue,
  parseTextOverflow,
  parseTextOverflowValue,
  serializeTextOverflow,
  textOverflowFromEnum,
  textOverflowToEnum,
} from '../../src/air-style/values.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { el, doc } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

// ---------------------------------------------------------------------------
// Valid parse: single keyword `clip` / `ellipsis` (CSS Text 3 §5.2 subset).
// ---------------------------------------------------------------------------

test('m945 parseTextOverflow accepts clip and ellipsis', () => {
  assert.equal(parseTextOverflow('clip'), 'clip');
  assert.equal(parseTextOverflow('ellipsis'), 'ellipsis');
});

test('m945 parseTextOverflow is case-insensitive and trims whitespace', () => {
  assert.equal(parseTextOverflow('ELLIPSIS'), 'ellipsis');
  assert.equal(parseTextOverflow('Clip'), 'clip');
  assert.equal(parseTextOverflow('  ellipsis  '), 'ellipsis');
  assert.equal(parseTextOverflow('\tCLIP\n'), 'clip');
  assert.equal(parseTextOverflow(' ellipsis !important'), 'ellipsis');
  assert.equal(parseTextOverflow('clip!important'), 'clip');
});

test('m945 text-overflow constants mirror the vec-layout enum table', () => {
  // Field-mapper vec-layout: 'text-overflow': { clip: 0, ellipsis: 1 }.
  assert.equal(TEXT_OVERFLOW_CLIP, 0);
  assert.equal(TEXT_OVERFLOW_ELLIPSIS, 1);
  assert.equal(TEXT_OVERFLOW_INITIAL, 'clip');
  assert.deepEqual(TEXT_OVERFLOW_KEYWORDS, ['clip', 'ellipsis']);
  assert.deepEqual(TEXT_OVERFLOW_PROPS, ['text-overflow']);
  assert.equal(Object.isFrozen(TEXT_OVERFLOW_KEYWORDS), true);
  assert.equal(Object.isFrozen(TEXT_OVERFLOW_PROPS), true);
});

test('m945 text-overflow enum conversion round-trips', () => {
  assert.equal(textOverflowToEnum('clip'), TEXT_OVERFLOW_CLIP);
  assert.equal(textOverflowToEnum('ellipsis'), TEXT_OVERFLOW_ELLIPSIS);
  assert.equal(textOverflowToEnum(' ELLIPSIS '), TEXT_OVERFLOW_ELLIPSIS);
  assert.equal(textOverflowFromEnum(TEXT_OVERFLOW_CLIP), 'clip');
  assert.equal(textOverflowFromEnum(TEXT_OVERFLOW_ELLIPSIS), 'ellipsis');
  assert.equal(textOverflowFromEnum(textOverflowToEnum('clip')), 'clip');
  assert.equal(textOverflowFromEnum(textOverflowToEnum('ellipsis')), 'ellipsis');
  assert.equal(textOverflowToEnum(textOverflowFromEnum(TEXT_OVERFLOW_CLIP)), TEXT_OVERFLOW_CLIP);
  assert.equal(textOverflowToEnum(textOverflowFromEnum(TEXT_OVERFLOW_ELLIPSIS)), TEXT_OVERFLOW_ELLIPSIS);
});

test('m945 text-overflow enum conversion fails closed without coercion', () => {
  assert.equal(textOverflowFromEnum('0'), null);
  assert.equal(textOverflowFromEnum('1'), null);
  assert.equal(textOverflowFromEnum(0.5), null);
  assert.equal(textOverflowFromEnum(2), null);
  assert.equal(textOverflowFromEnum(-1), null);
  assert.equal(textOverflowFromEnum(NaN), null);
  assert.equal(textOverflowFromEnum(null), null);
  assert.equal(textOverflowFromEnum(undefined), null);
  assert.equal(textOverflowFromEnum(Symbol('x')), null);
  assert.equal(textOverflowToEnum('banana'), null);
  assert.equal(textOverflowToEnum(''), null);
  assert.equal(textOverflowToEnum(null), null);
  assert.equal(textOverflowToEnum(1), null);
});

test('m945 serializeTextOverflow round-trips through parseTextOverflow', () => {
  for (const kw of ['clip', 'ellipsis']) {
    assert.equal(serializeTextOverflow(kw), kw);
    assert.equal(parseTextOverflow(serializeTextOverflow(kw)), kw);
  }
  assert.equal(serializeTextOverflow(' ELLIPSIS '), 'ellipsis');
  assert.equal(serializeTextOverflow('banana'), null);
  assert.equal(serializeTextOverflow('clip ellipsis'), null);
  assert.equal(serializeTextOverflow(null), null);
});

test('m945 parseTextOverflowValue dispatches by property name', () => {
  assert.equal(parseTextOverflowValue('text-overflow', 'ellipsis'), 'ellipsis');
  assert.equal(parseTextOverflowValue('text-overflow', 'clip'), 'clip');
  assert.equal(parseTextOverflowValue('textOverflow', ' ELLIPSIS '), 'ellipsis');
  assert.equal(parseTextOverflowValue('TEXT-OVERFLOW', 'clip'), 'clip');
  assert.equal(parseTextOverflowValue(' text-overflow ', 'clip'), 'clip');
  assert.equal(parseTextOverflowValue('overflow', 'ellipsis'), null);
  assert.equal(parseTextOverflowValue('white-space', 'ellipsis'), null);
  assert.equal(parseTextOverflowValue(null, 'ellipsis'), null);
  assert.equal(parseTextOverflowValue('text-overflow', 'banana'), null);
});

// ---------------------------------------------------------------------------
// Invalid values fail closed (null / false), never throw.
// ---------------------------------------------------------------------------

test('m945 parseTextOverflow rejects invalid strings', () => {
  assert.equal(parseTextOverflow('banana'), null);
  assert.equal(parseTextOverflow(''), null);
  assert.equal(parseTextOverflow('   '), null);
  assert.equal(parseTextOverflow('clip ellipsis'), null);
  assert.equal(parseTextOverflow('ellipsis clip'), null);
  assert.equal(parseTextOverflow('ellipsis,clip'), null);
  assert.equal(parseTextOverflow('ellipsis nowrap'), null);
  assert.equal(parseTextOverflow('"ellipsis"'), null);
  assert.equal(parseTextOverflow('ellipsis;'), null);
  assert.equal(parseTextOverflow('inherit'), null);
  assert.equal(parseTextOverflow('initial'), null);
  assert.equal(parseTextOverflow('unset'), null);
  assert.equal(parseTextOverflow('e\u0000llipsis'), null);
});

test('m945 parseTextOverflow rejects non-strings without throwing', () => {
  assert.equal(parseTextOverflow(null), null);
  assert.equal(parseTextOverflow(undefined), null);
  assert.equal(parseTextOverflow(0), null);
  assert.equal(parseTextOverflow(1), null);
  assert.equal(parseTextOverflow(true), null);
  assert.equal(parseTextOverflow(NaN), null);
  assert.equal(parseTextOverflow({}), null);
  assert.equal(parseTextOverflow([]), null);
  assert.equal(parseTextOverflow(Symbol('ellipsis')), null);
  assert.equal(parseTextOverflow(() => 'ellipsis'), null);
  // Hostile getters / proxies never throw out of the parser.
  const hostile = {};
  Object.defineProperty(hostile, 'textOverflow', {
    get() { throw new Error('boom'); },
  });
  Object.defineProperty(hostile, 'toString', {
    get() { throw new Error('boom'); },
  });
  assert.equal(parseTextOverflow(hostile), null);
  const proxy = new Proxy({}, {
    get() { throw new Error('boom'); },
  });
  assert.equal(parseTextOverflow(proxy), null);
  // Huge strings fail closed instead of scanning unbounded input.
  assert.equal(parseTextOverflow('ellipsis' + 'x'.repeat(8192)), null);
  assert.equal(parseTextOverflow('x'.repeat(8192)), null);
  assert.equal(isValidTextOverflowValue('ellipsis' + 'x'.repeat(8192)), false);
});

test('m945 isValidTextOverflowValue accepts only the keyword grammar', () => {
  assert.equal(isValidTextOverflowValue('clip'), true);
  assert.equal(isValidTextOverflowValue('ellipsis'), true);
  assert.equal(isValidTextOverflowValue(' ELLIPSIS '), true);
  assert.equal(isValidTextOverflowValue('banana'), false);
  assert.equal(isValidTextOverflowValue('clip ellipsis'), false);
  assert.equal(isValidTextOverflowValue(''), false);
  assert.equal(isValidTextOverflowValue(null), false);
  assert.equal(isValidTextOverflowValue(NaN), false);
  assert.equal(isValidTextOverflowValue(Symbol('x')), false);
});

test('m945 isValidTextOverflow dispatches by property name', () => {
  assert.equal(isValidTextOverflow('text-overflow', 'ellipsis'), true);
  assert.equal(isValidTextOverflow('text-overflow', 'clip'), true);
  assert.equal(isValidTextOverflow('textOverflow', 'ellipsis'), true);
  assert.equal(isValidTextOverflow('TEXT-OVERFLOW', ' ELLIPSIS '), true);
  assert.equal(isValidTextOverflow('text-overflow', 'banana'), false);
  assert.equal(isValidTextOverflow('text-overflow', 'clip ellipsis'), false);
  assert.equal(isValidTextOverflow('overflow', 'ellipsis'), false);
  assert.equal(isValidTextOverflow('white-space', 'ellipsis'), false);
  assert.equal(isValidTextOverflow('', 'ellipsis'), false);
  assert.equal(isValidTextOverflow(null, 'ellipsis'), false);
  assert.equal(isValidTextOverflow(Symbol('p'), 'ellipsis'), false);
  assert.equal(isValidTextOverflow('text-overflow', null), false);
  assert.equal(isValidTextOverflow('text-overflow', NaN), false);
});

test('m945 isValidSideTableTextOverflowValue mirrors the side-table validator shape', () => {
  assert.equal(isValidSideTableTextOverflowValue('text-overflow', 'ellipsis'), true);
  assert.equal(isValidSideTableTextOverflowValue('text-overflow', 'clip'), true);
  assert.equal(isValidSideTableTextOverflowValue('textOverflow', 'ellipsis'), true);
  assert.equal(isValidSideTableTextOverflowValue('text-overflow', 'banana'), false);
  assert.equal(isValidSideTableTextOverflowValue('overflow', 'hidden'), false);
  assert.equal(isValidSideTableTextOverflowValue(null, 'ellipsis'), false);
  assert.equal(isValidSideTableTextOverflowValue('text-overflow', undefined), false);
});

// ---------------------------------------------------------------------------
// Resolver integration (read-only): values.mjs has no central registry and
// the resolver's private isValidSideTableValue has no text-overflow branch,
// so today every declaration reaches the effective map and this module's
// parser is the strict gate consumers apply on top. A later resolver
// mission owns rejecting invalid declarations at cascade time; until then
// these tests pin the current pass-through and the values-side validation
// of exactly what the resolver stored.
// ---------------------------------------------------------------------------

test('m945 resolver effective map carries text-overflow for values-side validation', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.good', declarations: { textOverflow: 'ellipsis' } },
    { selector: '.clip', declarations: { 'text-overflow': 'clip' } },
    { selector: '.bad', declarations: { textOverflow: 'banana' } },
    { selector: '.upper', declarations: { textOverflow: ' ELLIPSIS ' } },
    { selector: '.two', declarations: { textOverflow: 'clip ellipsis' } },
    { selector: '.mix', declarations: { textOverflow: 'banana', 'text-overflow': 'ellipsis' } },
  ]);
  const good = el('div', { className: 'good' });
  const clip = el('div', { className: 'clip' });
  const bad = el('div', { className: 'bad' });
  const upper = el('div', { className: 'upper' });
  const two = el('div', { className: 'two' });
  const mix = el('div', { className: 'mix' });
  r.resolveTree(doc([good, clip, bad, upper, two, mix]), { viewport: VP });

  const effectiveOf = (node) => {
    const entry = r._lookupSideEntry(node);
    return entry ? entry.effective.get('text-overflow') : undefined;
  };

  // Accepted keywords (camelCase and kebab-case declarations both normalize
  // to the kebab longhand) parse to the normalized engine keyword.
  assert.equal(effectiveOf(good), 'ellipsis');
  assert.equal(parseTextOverflow(effectiveOf(good)), 'ellipsis');
  assert.equal(isValidTextOverflow('text-overflow', effectiveOf(good)), true);

  assert.equal(effectiveOf(clip), 'clip');
  assert.equal(parseTextOverflow(effectiveOf(clip)), 'clip');

  // Mixed valid+invalid declarations: the later (winning) kebab declaration
  // is what the effective map carries, and it validates.
  assert.equal(effectiveOf(mix), 'ellipsis');
  assert.equal(parseTextOverflow(effectiveOf(mix)), 'ellipsis');

  // Current resolver behavior (no text-overflow branch in
  // isValidSideTableValue): invalid / out-of-subset values still reach the
  // effective map verbatim, so values.mjs validation is the fail-closed
  // gate: 'banana' and the two-keyword form parse to null / invalid.
  assert.equal(effectiveOf(bad), 'banana');
  assert.equal(parseTextOverflow(effectiveOf(bad)), null);
  assert.equal(isValidTextOverflow('text-overflow', effectiveOf(bad)), false);
  assert.equal(isValidSideTableTextOverflowValue('text-overflow', effectiveOf(bad)), false);

  assert.equal(effectiveOf(two), 'clip ellipsis');
  assert.equal(parseTextOverflow(effectiveOf(two)), null);
  assert.equal(isValidTextOverflowValue(effectiveOf(two)), false);
});

test('m945 resolver upper-case declaration normalizes through the parser', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.upper', declarations: { textOverflow: ' ELLIPSIS ' } },
  ]);
  const upper = el('div', { className: 'upper' });
  r.resolveTree(doc([upper]), { viewport: VP });
  const entry = r._lookupSideEntry(upper);
  const raw = entry ? entry.effective.get('text-overflow') : undefined;
  assert.equal(raw, 'ELLIPSIS');
  assert.equal(parseTextOverflow(raw), 'ellipsis');
  assert.equal(textOverflowToEnum(parseTextOverflow(raw)), TEXT_OVERFLOW_ELLIPSIS);
});
