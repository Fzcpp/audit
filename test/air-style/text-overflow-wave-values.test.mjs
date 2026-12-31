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
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { STYLE_V2_REV1_TEXT_OVERFLOW } from '../../src/air-contracts/style-record-v2.mjs';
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
// Kernel integration: the style kernel cascade parses text-overflow with the
// same keyword grammar and fails invalid declarations closed (word 121 stays
// 0 and getTextOverflow() is undefined); the values-side parser stays the
// strict gate on the resolved keyword.
// ---------------------------------------------------------------------------

test('m945 kernel row carries text-overflow for values-side validation', () => {
  const r = createKernelTestHarness([
    { selector: '.good', declarations: { textOverflow: 'ellipsis' } },
    { selector: '.clip', declarations: { 'text-overflow': 'clip' } },
    { selector: '.bad', declarations: { textOverflow: 'banana' } },
    { selector: '.upper', declarations: { textOverflow: ' ELLIPSIS ' } },
    { selector: '.two', declarations: { textOverflow: 'clip ellipsis' } },
    { selector: '.mix', declarations: { textOverflow: 'banana', 'text-overflow': 'ellipsis' } },
  ]);
  try {
    const good = el('div', { className: 'good' });
    const clip = el('div', { className: 'clip' });
    const bad = el('div', { className: 'bad' });
    const upper = el('div', { className: 'upper' });
    const two = el('div', { className: 'two' });
    const mix = el('div', { className: 'mix' });
    r.resolveTree(doc([good, clip, bad, upper, two, mix]), { viewport: VP });

    // Accepted keywords (camelCase and kebab-case declarations both normalize
    // to the kebab longhand) resolve to the normalized engine keyword.
    assert.equal(r.getTextOverflow(good), 'ellipsis');
    assert.equal(parseTextOverflow(r.getTextOverflow(good)), 'ellipsis');
    assert.equal(isValidTextOverflow('text-overflow', r.getTextOverflow(good)), true);
    assert.equal(r.getStyleRecordV2(good)[121], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);

    assert.equal(r.getTextOverflow(clip), 'clip');
    assert.equal(parseTextOverflow(r.getTextOverflow(clip)), 'clip');
    assert.equal(r.getStyleRecordV2(clip)[121], STYLE_V2_REV1_TEXT_OVERFLOW.clip);

    // Mixed valid+invalid declarations: the later (winning) kebab declaration
    // is the one that survives the cascade and validates.
    assert.equal(r.getTextOverflow(mix), 'ellipsis');
    assert.equal(parseTextOverflow(r.getTextOverflow(mix)), 'ellipsis');

    // Invalid / out-of-subset values fail closed at cascade time: word 121
    // stays 0 and no keyword is exposed; the values-side grammar also
    // rejects the raw strings.
    assert.equal(r.getTextOverflow(bad), undefined);
    assert.equal(r.getStyleRecordV2(bad)[121], 0, 'invalid text-overflow leaves word 121 at initial 0');
    assert.equal(parseTextOverflow('banana'), null);
    assert.equal(isValidTextOverflow('text-overflow', 'banana'), false);
    assert.equal(isValidSideTableTextOverflowValue('text-overflow', 'banana'), false);

    assert.equal(r.getTextOverflow(two), undefined);
    assert.equal(r.getStyleRecordV2(two)[121], 0, 'two-keyword form leaves word 121 at initial 0');
    assert.equal(parseTextOverflow('clip ellipsis'), null);
    assert.equal(isValidTextOverflowValue('clip ellipsis'), false);
  } finally {
    r.dispose();
  }
});

test('m945 kernel upper-case declaration normalizes through the parser', () => {
  const r = createKernelTestHarness([
    { selector: '.upper', declarations: { textOverflow: ' ELLIPSIS ' } },
  ]);
  try {
    const upper = el('div', { className: 'upper' });
    r.resolveTree(doc([upper]), { viewport: VP });
    const raw = r.getTextOverflow(upper);
    assert.equal(raw, 'ellipsis');
    assert.equal(parseTextOverflow(raw), 'ellipsis');
    assert.equal(textOverflowToEnum(parseTextOverflow(raw)), TEXT_OVERFLOW_ELLIPSIS);
    assert.equal(r.getStyleRecordV2(upper)[121], STYLE_V2_REV1_TEXT_OVERFLOW.ellipsis);
  } finally {
    r.dispose();
  }
});
