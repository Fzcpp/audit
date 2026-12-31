import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ISOLATION_INITIAL,
  ISOLATION_KEYWORDS,
  ISOLATION_PROPS,
  MIX_BLEND_MODE_INITIAL,
  MIX_BLEND_MODE_KEYWORDS,
  MIX_BLEND_MODE_PROPS,
  TEXT_DECORATION_INITIAL,
  TEXT_DECORATION_LINE_KEYWORDS,
  TEXT_DECORATION_PROPS,
  isValidIsolation,
  isValidMixBlendMode,
  isValidSideTableIsolationValue,
  isValidSideTableMixBlendModeValue,
  isValidSideTableTextDecorationValue,
  isValidSideTableTextOverflowValue,
  isValidTextDecoration,
  parseIsolation,
  parseMixBlendMode,
  parseTextDecoration,
  serializeIsolation,
  serializeMixBlendMode,
  serializeTextDecoration,
} from '../../src/air-style/values.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { classifyLayerBlendMode, LINEAR_BLEND_ID_BY_MODE } from '../../src/air-composite/group-layer.mjs';
import { normalizeTextDecoration } from '../air-runtime/oracle/render-plan-oracle.mjs';
import { el, doc } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

const EXPECTED_BLEND_KEYWORDS = [
  'normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten',
  'color-dodge', 'color-burn', 'hard-light', 'soft-light', 'difference',
  'exclusion', 'hue', 'saturation', 'color', 'luminosity',
];

function hostileValues() {
  const throwingGetter = {};
  Object.defineProperty(throwingGetter, 'toString', {
    get() { throw new Error('hostile toString'); },
  });
  Object.defineProperty(throwingGetter, 'valueOf', {
    get() { throw new Error('hostile valueOf'); },
  });
  const throwingProxy = new Proxy({}, {
    get() { throw new Error('hostile proxy get'); },
    getOwnPropertyDescriptor() { throw new Error('hostile gopd'); },
    ownKeys() { throw new Error('hostile ownKeys'); },
  });
  let revokedProxy;
  try {
    const target = { lines: ['underline'] };
    const revocable = Proxy.revocable(target, {});
    revocable.revoke();
    revokedProxy = revocable.proxy;
  } catch {
    revokedProxy = null;
  }
  return [
    null, undefined, true, false, 0, 1, NaN, Infinity, -Infinity,
    Symbol('screen'), Symbol('underline'),
    {}, [], () => 'screen', throwingGetter, throwingProxy,
    new String('screen'), new String('underline'),
    ...(revokedProxy ? [revokedProxy] : []),
  ];
}

function effectiveOf(resolver, node, prop) {
  const entry = resolver._lookupSideEntry(node);
  return entry && entry.effective ? entry.effective.get(prop) : undefined;
}

// ---------------------------------------------------------------------------
// Constants and exact consumer keyword sets.
// ---------------------------------------------------------------------------

test('m964 mix-blend-mode keyword constants match air-composite M853 blend table', () => {
  assert.deepEqual([...MIX_BLEND_MODE_KEYWORDS], EXPECTED_BLEND_KEYWORDS);
  assert.deepEqual([...MIX_BLEND_MODE_PROPS], ['mix-blend-mode']);
  assert.equal(MIX_BLEND_MODE_INITIAL, 'normal');
  assert.equal(Object.isFrozen(MIX_BLEND_MODE_KEYWORDS), true);
  assert.equal(Object.isFrozen(MIX_BLEND_MODE_PROPS), true);
  for (const kw of MIX_BLEND_MODE_KEYWORDS) {
    assert.equal(typeof LINEAR_BLEND_ID_BY_MODE[kw], 'number');
    const classified = classifyLayerBlendMode(kw);
    assert.equal(classified.supported, true);
    assert.equal(classified.cssBlendMode, kw);
  }
});

test('m964 isolation and text-decoration constants are frozen and aligned', () => {
  assert.deepEqual([...ISOLATION_KEYWORDS], ['auto', 'isolate']);
  assert.deepEqual([...ISOLATION_PROPS], ['isolation']);
  assert.equal(ISOLATION_INITIAL, 'auto');
  assert.deepEqual([...TEXT_DECORATION_LINE_KEYWORDS], ['underline', 'line-through']);
  assert.deepEqual([...TEXT_DECORATION_PROPS], ['text-decoration']);
  assert.equal(TEXT_DECORATION_INITIAL, 'none');
  assert.equal(Object.isFrozen(ISOLATION_KEYWORDS), true);
  assert.equal(Object.isFrozen(TEXT_DECORATION_LINE_KEYWORDS), true);
});

// ---------------------------------------------------------------------------
// Direct parser / validator unit tests: mix-blend-mode.
// ---------------------------------------------------------------------------

test('m964 parseMixBlendMode accepts all 16 keywords with case/whitespace/!important', () => {
  for (const kw of EXPECTED_BLEND_KEYWORDS) {
    assert.equal(parseMixBlendMode(kw), kw);
    assert.equal(parseMixBlendMode(kw.toUpperCase()), kw);
    assert.equal(parseMixBlendMode(`  \t${kw}\n `), kw);
    assert.equal(parseMixBlendMode(`${kw} !important`), kw);
    assert.equal(parseMixBlendMode(`${kw.toUpperCase()}!IMPORTANT`), kw);
    assert.equal(isValidMixBlendMode(kw), true);
    assert.equal(serializeMixBlendMode(` ${kw.toUpperCase()} `), kw);
    assert.equal(parseMixBlendMode(serializeMixBlendMode(kw)), kw);
  }
});

test('m964 parseMixBlendMode rejects invalid keywords and fail-closed edge cases', () => {
  const invalid = [
    '', '   ', 'banana', 'plus-lighter', 'plus-darker', 'over', 'source-over',
    'screen multiply', 'screen,multiply', '"screen"', "'screen'", 'screen;',
    'inherit', 'initial', 'unset', 'revert', '!important', 'screen ! important',
    'screen !important extra', 's creen', 'screen\0', 'scre en',
  ];
  for (const text of invalid) {
    assert.equal(parseMixBlendMode(text), null, `expected null for ${JSON.stringify(text)}`);
    assert.equal(isValidMixBlendMode(text), false);
    assert.equal(serializeMixBlendMode(text), null);
  }
  assert.equal(isValidMixBlendMode('screen' + 'x'.repeat(8192)), false);
  assert.equal(parseMixBlendMode('x'.repeat(8192)), null);
  assert.equal(parseMixBlendMode('screen' + ' '.repeat(8192)), null);
});

test('m964 mix-blend-mode validators never throw on hostile non-string inputs', () => {
  for (const bad of hostileValues()) {
    assert.doesNotThrow(() => parseMixBlendMode(bad));
    assert.doesNotThrow(() => isValidMixBlendMode(bad));
    assert.doesNotThrow(() => isValidSideTableMixBlendModeValue(bad, 'screen'));
    assert.doesNotThrow(() => isValidSideTableMixBlendModeValue('mix-blend-mode', bad));
    assert.equal(parseMixBlendMode(bad), null);
    assert.equal(isValidMixBlendMode(bad), false);
    assert.equal(isValidSideTableMixBlendModeValue('mix-blend-mode', bad), false);
  }
});

test('m964 isValidSideTableMixBlendModeValue dispatches by property name', () => {
  assert.equal(isValidSideTableMixBlendModeValue('mix-blend-mode', 'screen'), true);
  assert.equal(isValidSideTableMixBlendModeValue('mixBlendMode', 'multiply'), true);
  assert.equal(isValidSideTableMixBlendModeValue(' MIX-BLEND-MODE ', 'overlay'), true);
  assert.equal(isValidSideTableMixBlendModeValue('mix-blend-mode', 'banana'), false);
  assert.equal(isValidSideTableMixBlendModeValue('isolation', 'screen'), false);
  assert.equal(isValidSideTableMixBlendModeValue('', 'screen'), false);
});

// ---------------------------------------------------------------------------
// Direct parser / validator unit tests: isolation.
// ---------------------------------------------------------------------------

test('m964 parseIsolation accepts auto and isolate only', () => {
  for (const kw of ['auto', 'isolate']) {
    assert.equal(parseIsolation(kw), kw);
    assert.equal(parseIsolation(kw.toUpperCase()), kw);
    assert.equal(parseIsolation(`  ${kw} !important `), kw);
    assert.equal(isValidIsolation(kw), true);
    assert.equal(serializeIsolation(kw), kw);
  }
  for (const bad of ['', 'none', 'banana', 'isolate auto', 'auto isolate', 'inherit', 'initial', 'unset', 'isolate,auto']) {
    assert.equal(parseIsolation(bad), null);
    assert.equal(isValidIsolation(bad), false);
    assert.equal(serializeIsolation(bad), null);
  }
  for (const bad of hostileValues()) {
    assert.doesNotThrow(() => parseIsolation(bad));
    assert.doesNotThrow(() => isValidIsolation(bad));
    assert.doesNotThrow(() => isValidSideTableIsolationValue(bad, 'isolate'));
    assert.doesNotThrow(() => isValidSideTableIsolationValue('isolation', bad));
    assert.equal(parseIsolation(bad), null);
    assert.equal(isValidIsolation(bad), false);
    assert.equal(isValidSideTableIsolationValue('isolation', bad), false);
  }
  assert.equal(isValidIsolation('isolate' + 'x'.repeat(8192)), false);
  assert.equal(isValidSideTableIsolationValue('isolation', 'isolate'), true);
  assert.equal(isValidSideTableIsolationValue('mix-blend-mode', 'isolate'), false);
});

// ---------------------------------------------------------------------------
// Direct parser / validator unit tests: text-decoration subset.
// ---------------------------------------------------------------------------

test('m964 parseTextDecoration returns render-plan compatible decoration records', () => {
  const cases = [
    ['none', []],
    ['underline', ['underline']],
    ['line-through', ['line-through']],
    ['underline line-through', ['underline', 'line-through']],
    ['line-through underline', ['underline', 'line-through']],
    ['  LINE-THROUGH   underline !important ', ['underline', 'line-through']],
  ];
  for (const [text, expectedLines] of cases) {
    const record = parseTextDecoration(text);
    assert.deepEqual(record, {
      lines: expectedLines,
      style: 'solid',
      color: null,
      thickness: null,
      offset: null,
    });
    assert.equal(isValidTextDecoration(text), true);
    const expectedRuntime = expectedLines.length === 0 ? null : {
      lines: expectedLines,
      style: 'solid',
      color: null,
      thickness: null,
      offset: null,
    };
    assert.deepEqual(normalizeTextDecoration(record), expectedRuntime);
    assert.deepEqual(normalizeTextDecoration({ textDecoration: serializeTextDecoration(record) }), expectedRuntime);
    assert.equal(isValidTextDecoration(serializeTextDecoration(record)), true);
    assert.equal(serializeTextDecoration(parseTextDecoration(text)), serializeTextDecoration(text));
  }
});

test('m964 text-decoration rejects out-of-subset and malformed values', () => {
  const invalid = [
    '', '   ', 'banana', 'overline', 'blink', 'solid', 'wavy', 'red', '2px', 'auto',
    'none underline', 'underline none', 'none line-through', 'line-through none',
    'underline underline', 'line-through line-through', 'underline line-through underline',
    'none none', 'underline, line-through', '"underline"', 'inherit', 'initial', 'unset',
    '!important', 'underline !important line-through',
  ];
  for (const text of invalid) {
    assert.equal(parseTextDecoration(text), null, `expected null for ${JSON.stringify(text)}`);
    assert.equal(isValidTextDecoration(text), false);
    assert.equal(serializeTextDecoration(text), null);
  }
  assert.equal(isValidTextDecoration('underline' + 'x'.repeat(8192)), false);
  for (const bad of hostileValues()) {
    assert.doesNotThrow(() => parseTextDecoration(bad));
    assert.doesNotThrow(() => isValidTextDecoration(bad));
    assert.doesNotThrow(() => serializeTextDecoration(bad));
    assert.doesNotThrow(() => serializeTextDecoration({ lines: bad }));
    assert.doesNotThrow(() => serializeTextDecoration(bad === null ? null : { get lines() { throw new Error('boom'); } }));
    assert.doesNotThrow(() => isValidSideTableTextDecorationValue(bad, 'underline'));
    assert.doesNotThrow(() => isValidSideTableTextDecorationValue('text-decoration', bad));
    assert.equal(parseTextDecoration(bad), null);
    assert.equal(isValidTextDecoration(bad), false);
    assert.equal(isValidSideTableTextDecorationValue('text-decoration', bad), false);
  }
  assert.equal(isValidSideTableTextDecorationValue('textDecoration', 'underline line-through'), true);
  assert.equal(isValidSideTableTextDecorationValue('text-decoration', 'banana'), false);
  assert.equal(isValidSideTableTextDecorationValue('mix-blend-mode', 'underline'), false);
});

// ---------------------------------------------------------------------------
// Real StyleResolver integration: stylesheet rules and inline declarations.
// ---------------------------------------------------------------------------

test('m964 StyleResolver accepts mix-blend-mode, isolation and text-decoration in effective map', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.screen', declarations: { 'mix-blend-mode': 'screen' } },
    { selector: '.multiply', declarations: 'mix-blend-mode: multiply' },
    { selector: '.iso', declarations: { isolation: 'isolate' } },
    { selector: '.ul', declarations: { 'text-decoration': 'underline' } },
    { selector: '.lt', declarations: 'text-decoration: line-through' },
    { selector: '.combo', declarations: { 'mix-blend-mode': 'SCREEN', isolation: 'ISOLATE', 'text-decoration': 'underline line-through' } },
  ]);
  const screen = el('div', { className: 'screen' });
  const multiply = el('div', { className: 'multiply' });
  const iso = el('div', { className: 'iso' });
  const ul = el('div', { className: 'ul' });
  const lt = el('div', { className: 'lt' });
  const combo = el('div', { className: 'combo' });
  const inline = el('div', { style: 'mix-blend-mode: color-dodge; isolation: isolate; text-decoration: line-through underline' });
  r.resolveTree(doc([screen, multiply, iso, ul, lt, combo, inline]), { viewport: VP });

  assert.equal(effectiveOf(r, screen, 'mix-blend-mode'), 'screen');
  assert.equal(effectiveOf(r, multiply, 'mix-blend-mode'), 'multiply');
  assert.equal(effectiveOf(r, iso, 'isolation'), 'isolate');
  assert.equal(effectiveOf(r, ul, 'text-decoration'), 'underline');
  assert.equal(effectiveOf(r, lt, 'text-decoration'), 'line-through');

  assert.equal(effectiveOf(r, combo, 'mix-blend-mode'), 'SCREEN');
  assert.equal(parseMixBlendMode(effectiveOf(r, combo, 'mix-blend-mode')), 'screen');
  assert.equal(parseIsolation(effectiveOf(r, combo, 'isolation')), 'isolate');
  assert.deepEqual(normalizeTextDecoration(effectiveOf(r, combo, 'text-decoration')), {
    lines: ['underline', 'line-through'],
    style: 'solid',
    color: null,
    thickness: null,
    offset: null,
  });

  assert.equal(classifyLayerBlendMode(effectiveOf(r, screen, 'mix-blend-mode')).cssBlendMode, 'screen');
  assert.equal(classifyLayerBlendMode(effectiveOf(r, multiply, 'mix-blend-mode')).cssBlendMode, 'multiply');

  // Inline camelCase and CSS declaration strings both normalize to kebab longhands.
  assert.equal(effectiveOf(r, inline, 'mix-blend-mode'), 'color-dodge');
  assert.equal(effectiveOf(r, inline, 'isolation'), 'isolate');
  assert.deepEqual(normalizeTextDecoration(effectiveOf(r, inline, 'text-decoration')).lines, ['underline', 'line-through']);
  const inlineCamel = el('div', { style: { mixBlendMode: 'multiply', isolation: 'isolate', textDecoration: 'underline' } });
  r.resolveTree(doc([inlineCamel]), { viewport: VP });
  assert.equal(effectiveOf(r, inlineCamel, 'mix-blend-mode'), 'multiply');
  assert.equal(effectiveOf(r, inlineCamel, 'isolation'), 'isolate');
  assert.equal(effectiveOf(r, inlineCamel, 'text-decoration'), 'underline');
});

test('m964 StyleResolver rejects invalid mix-blend-mode, isolation and text-decoration values', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.bad', declarations: { 'mix-blend-mode': 'banana', isolation: 'banana', 'text-decoration': 'banana' } },
    { selector: '.ood', declarations: { 'mix-blend-mode': 'plus-lighter', isolation: 'none', 'text-decoration': 'none underline' } },
    { selector: '.valid', declarations: { 'mix-blend-mode': 'screen', isolation: 'isolate', 'text-decoration': 'underline' } },
    { selector: '.valid.bad', declarations: { 'mix-blend-mode': 'banana', isolation: 'banana', 'text-decoration': 'banana' } },
    { selector: '.override-good', declarations: { 'mix-blend-mode': 'multiply' } },
    { selector: '.override-good', declarations: { 'mix-blend-mode': 'banana', 'text-decoration': 'underline !important extra' } },
  ]);
  const bad = el('div', { className: 'bad' });
  const ood = el('div', { className: 'ood' });
  const validBad = el('div', { className: 'valid bad' });
  const overrideGood = el('div', { className: 'override-good' });
  const inlineBad = el('div', { style: 'mix-blend-mode: banana; isolation: banana; text-decoration: banana' });
  r.resolveTree(doc([bad, ood, validBad, overrideGood, inlineBad]), { viewport: VP });

  for (const node of [bad, ood, inlineBad]) {
    assert.equal(effectiveOf(r, node, 'mix-blend-mode'), undefined);
    assert.equal(effectiveOf(r, node, 'isolation'), undefined);
    assert.equal(effectiveOf(r, node, 'text-decoration'), undefined);
  }
  // Invalid higher-priority declarations are dropped at cascade filtering, so
  // an earlier valid declaration of the same property still wins.
  assert.equal(effectiveOf(r, validBad, 'mix-blend-mode'), 'screen');
  assert.equal(effectiveOf(r, validBad, 'isolation'), 'isolate');
  assert.equal(effectiveOf(r, validBad, 'text-decoration'), 'underline');
  assert.equal(effectiveOf(r, overrideGood, 'mix-blend-mode'), 'multiply');
  assert.equal(effectiveOf(r, overrideGood, 'text-decoration'), undefined);
});

test('m964 StyleResolver handles CSS-wide keywords, !important and no-pollution defaults', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.important', declarations: 'mix-blend-mode: screen !important; isolation: isolate !important; text-decoration: underline !important' },
    { selector: '.initial', declarations: { 'mix-blend-mode': 'initial', isolation: 'initial', 'text-decoration': 'initial' } },
    { selector: '.plain', declarations: { color: '#ff0000' } },
  ]);
  const important = el('div', { className: 'important' });
  const initial = el('div', { className: 'initial' });
  const plain = el('div', { className: 'plain' });
  r.resolveTree(doc([important, initial, plain]), { viewport: VP });

  assert.equal(effectiveOf(r, important, 'mix-blend-mode'), 'screen');
  assert.equal(effectiveOf(r, important, 'isolation'), 'isolate');
  assert.equal(effectiveOf(r, important, 'text-decoration'), 'underline');
  // CSS-wide keywords are handled by the resolver cascade (outside value validators).
  assert.equal(effectiveOf(r, initial, 'mix-blend-mode'), undefined);
  assert.equal(effectiveOf(r, initial, 'isolation'), undefined);
  assert.equal(effectiveOf(r, initial, 'text-decoration'), undefined);
  // Undeclared properties remain absent (no synthetic keys added to effective).
  assert.equal(effectiveOf(r, plain, 'mix-blend-mode'), undefined);
  assert.equal(effectiveOf(r, plain, 'isolation'), undefined);
  assert.equal(effectiveOf(r, plain, 'text-decoration'), undefined);
});

test('m964 M945 text-overflow pass-through behavior in resolver stays unchanged', () => {
  assert.equal(isValidSideTableTextOverflowValue('text-overflow', 'banana'), false);
  assert.equal(isValidSideTableTextOverflowValue('text-overflow', 'ellipsis'), true);

  const r = new StyleResolver();
  r.setRules([
    { selector: '.good', declarations: { 'text-overflow': 'ellipsis' } },
    { selector: '.bad', declarations: { 'text-overflow': 'banana' } },
  ]);
  const good = el('div', { className: 'good' });
  const bad = el('div', { className: 'bad' });
  r.resolveTree(doc([good, bad]), { viewport: VP });

  assert.equal(effectiveOf(r, good, 'text-overflow'), 'ellipsis');
  assert.equal(effectiveOf(r, bad, 'text-overflow'), 'banana');
});
