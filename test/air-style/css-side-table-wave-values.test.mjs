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
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { classifyLayerBlendMode, LINEAR_BLEND_ID_BY_MODE } from '../../src/air-composite/group-layer.mjs';
import { normalizeTextDecoration } from '../../src/air-runtime/render-plan-style.mjs';
import { decodeStyleRecordV2Strict } from '../../src/air-contracts/style-record-v2.mjs';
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
// Kernel integration: stylesheet rules and inline declarations land in the
// StyleRecord v2 rev2 extras pack (words 126/127).
// ---------------------------------------------------------------------------

function extrasOf(harness, res, node) {
  const row = res.stylesV2.get(node);
  assert.ok(row, 'resolved v2 row');
  return decodeStyleRecordV2Strict(row, { gradientRegistrySize: 0 });
}

test('m964 kernel resolves mix-blend-mode, isolation and text-decoration in the v2 extras pack', () => {
  const harness = createKernelTestHarness([
    { selector: '.screen', declarations: { 'mix-blend-mode': 'screen' } },
    { selector: '.multiply', declarations: 'mix-blend-mode: multiply' },
    { selector: '.iso', declarations: { isolation: 'isolate' } },
    { selector: '.ul', declarations: { 'text-decoration': 'underline' } },
    { selector: '.lt', declarations: 'text-decoration: line-through' },
    { selector: '.combo', declarations: { 'mix-blend-mode': 'SCREEN', isolation: 'ISOLATE', 'text-decoration': 'underline line-through' } },
  ]);
  try {
    const screen = el('div', { className: 'screen' });
    const multiply = el('div', { className: 'multiply' });
    const iso = el('div', { className: 'iso' });
    const ul = el('div', { className: 'ul' });
    const lt = el('div', { className: 'lt' });
    const combo = el('div', { className: 'combo' });
    const inline = el('div', { style: 'mix-blend-mode: color-dodge; isolation: isolate; text-decoration: line-through underline' });
    const inlineCamel = el('div', { style: { mixBlendMode: 'multiply', isolation: 'isolate', textDecoration: 'underline' } });
    const res = harness.resolveTree(doc([screen, multiply, iso, ul, lt, combo, inline, inlineCamel]), { viewport: VP });

    assert.equal(extrasOf(harness, res, screen).mixBlendModeKeyword, 'screen');
    assert.equal(extrasOf(harness, res, multiply).mixBlendModeKeyword, 'multiply');
    assert.equal(extrasOf(harness, res, iso).isolationKeyword, 'isolate');
    assert.equal(extrasOf(harness, res, ul).textDecoration.underline, true);
    assert.equal(extrasOf(harness, res, ul).textDecoration.lineThrough, false);
    assert.equal(extrasOf(harness, res, lt).textDecoration.lineThrough, true);
    assert.equal(extrasOf(harness, res, lt).textDecoration.underline, false);

    const comboDecoded = extrasOf(harness, res, combo);
    assert.equal(comboDecoded.mixBlendModeKeyword, 'screen', 'keywords normalize to lowercase');
    assert.equal(comboDecoded.isolationKeyword, 'isolate');
    assert.equal(comboDecoded.textDecoration.bits, 3);
    assert.equal(comboDecoded.textDecoration.underline, true);
    assert.equal(comboDecoded.textDecoration.lineThrough, true);

    assert.equal(classifyLayerBlendMode(extrasOf(harness, res, screen).mixBlendModeKeyword).cssBlendMode, 'screen');
    assert.equal(classifyLayerBlendMode(extrasOf(harness, res, multiply).mixBlendModeKeyword).cssBlendMode, 'multiply');

    const inlineDecoded = extrasOf(harness, res, inline);
    assert.equal(inlineDecoded.mixBlendModeKeyword, 'color-dodge');
    assert.equal(inlineDecoded.isolationKeyword, 'isolate');
    assert.deepEqual(normalizeTextDecoration(inlineDecoded.textDecoration.keyword).lines, ['underline', 'line-through']);

    const camelDecoded = extrasOf(harness, res, inlineCamel);
    assert.equal(camelDecoded.mixBlendModeKeyword, 'multiply');
    assert.equal(camelDecoded.isolationKeyword, 'isolate');
    assert.equal(camelDecoded.textDecoration.bits, 1);
  } finally {
    harness.dispose();
  }
});

test('m964 kernel drops invalid mix-blend-mode, isolation and text-decoration values', () => {
  const harness = createKernelTestHarness([
    { selector: '.bad', declarations: { 'mix-blend-mode': 'banana', isolation: 'banana', 'text-decoration': 'banana' } },
    { selector: '.ood', declarations: { 'mix-blend-mode': 'plus-lighter', isolation: 'none', 'text-decoration': 'none underline' } },
    { selector: '.valid', declarations: { 'mix-blend-mode': 'screen', isolation: 'isolate', 'text-decoration': 'underline' } },
    { selector: '.valid.bad', declarations: { 'mix-blend-mode': 'banana', isolation: 'banana', 'text-decoration': 'banana' } },
    { selector: '.override-good', declarations: { 'mix-blend-mode': 'multiply' } },
    { selector: '.override-good', declarations: { 'mix-blend-mode': 'banana', 'text-decoration': 'underline !important extra' } },
  ]);
  try {
    const bad = el('div', { className: 'bad' });
    const ood = el('div', { className: 'ood' });
    const validBad = el('div', { className: 'valid bad' });
    const overrideGood = el('div', { className: 'override-good' });
    const inlineBad = el('div', { style: 'mix-blend-mode: banana; isolation: banana; text-decoration: banana' });
    const res = harness.resolveTree(doc([bad, ood, validBad, overrideGood, inlineBad]), { viewport: VP });

    for (const node of [bad, ood, inlineBad]) {
      const d = extrasOf(harness, res, node);
      assert.equal(d.mixBlendModeKeyword, null, 'invalid mix-blend-mode is dropped by the cascade');
      assert.equal(d.isolationKeyword, null);
      assert.equal(d.textDecoration.bits, 0);
    }
    // Invalid higher-priority declarations are dropped at cascade filtering, so
    // an earlier valid declaration of the same property still wins.
    const validBadDecoded = extrasOf(harness, res, validBad);
    assert.equal(validBadDecoded.mixBlendModeKeyword, 'screen');
    assert.equal(validBadDecoded.isolationKeyword, 'isolate');
    assert.equal(validBadDecoded.textDecoration.bits, 1);
    const overrideDecoded = extrasOf(harness, res, overrideGood);
    assert.equal(overrideDecoded.mixBlendModeKeyword, 'multiply');
    assert.equal(overrideDecoded.textDecoration.bits, 0);
  } finally {
    harness.dispose();
  }
});

test('m964 kernel handles CSS-wide keywords, !important and no-pollution defaults', () => {
  const harness = createKernelTestHarness([
    { selector: '.important', declarations: 'mix-blend-mode: screen !important; isolation: isolate !important; text-decoration: underline !important' },
    { selector: '.initial', declarations: { 'mix-blend-mode': 'initial', isolation: 'initial', 'text-decoration': 'initial' } },
    { selector: '.plain', declarations: { color: '#ff0000' } },
  ]);
  try {
    const important = el('div', { className: 'important' });
    const initial = el('div', { className: 'initial' });
    const plain = el('div', { className: 'plain' });
    const res = harness.resolveTree(doc([important, initial, plain]), { viewport: VP });

    const impDecoded = extrasOf(harness, res, important);
    assert.equal(impDecoded.mixBlendModeKeyword, 'screen');
    assert.equal(impDecoded.isolationKeyword, 'isolate');
    assert.equal(impDecoded.textDecoration.bits, 1);
    // CSS-wide `initial` resets to the initial value: no extras bits are set.
    const initDecoded = extrasOf(harness, res, initial);
    assert.equal(initDecoded.mixBlendModeKeyword, null);
    assert.equal(initDecoded.isolationKeyword, null);
    assert.equal(initDecoded.textDecoration.bits, 0);
    // Undeclared properties remain absent.
    const plainDecoded = extrasOf(harness, res, plain);
    assert.equal(plainDecoded.mixBlendModeKeyword, null);
    assert.equal(plainDecoded.isolationKeyword, null);
    assert.equal(plainDecoded.textDecoration.bits, 0);
  } finally {
    harness.dispose();
  }
});

test('m964 M945 text-overflow pass-through behavior in kernel stays unchanged', () => {
  assert.equal(isValidSideTableTextOverflowValue('text-overflow', 'banana'), false);
  assert.equal(isValidSideTableTextOverflowValue('text-overflow', 'ellipsis'), true);

  const harness = createKernelTestHarness([
    { selector: '.good', declarations: { 'text-overflow': 'ellipsis' } },
    { selector: '.bad', declarations: { 'text-overflow': 'banana' } },
  ]);
  try {
    const good = el('div', { className: 'good' });
    const bad = el('div', { className: 'bad' });
    const res = harness.resolveTree(doc([good, bad]), { viewport: VP });
    assert.equal(harness.getTextOverflow(good), 'ellipsis');
    assert.equal(res.stylesV2.get(good)[121], 2, 'rev1 textOverflow word = ellipsis (2)');
    // Kernel cascade filters the invalid keyword out (CSS error handling), so
    // the node keeps the unset initial value instead of a pass-through string.
    assert.equal(harness.getTextOverflow(bad), undefined);
    assert.equal(res.stylesV2.get(bad)[121], 0);
  } finally {
    harness.dispose();
  }
});
