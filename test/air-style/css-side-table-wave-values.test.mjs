import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseTextOverflow } from '../../src/air-contracts/side-records.mjs';
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { classifyLayerBlendMode, LINEAR_BLEND_ID_BY_MODE } from '../../src/air-composite/group-layer.mjs';
import { normalizeTextDecoration } from '../../src/air-runtime/render-plan-style.mjs';
import {
  STYLE_V2_REV2_BLEND,
  STYLE_V2_REV2_ISOLATION,
  STYLE_V2_REV2_TEXT_DECORATION,
  decodeStyleRecordV2Strict,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  rev2IsolationCode,
  rev2MixBlendModeCode,
  rev2TextDecorationBits,
} from '../../src/air-style/style-record-v2-emit.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';
import { el, doc } from './helpers.mjs';

// ADR-030/033: the legacy JS value parser is retired. Keyword validation runs
// on the real Rust value kernel through value-core-adapter, the canonical
// rev2 extras packing runs through the pure emitter helpers, and declaration
// dispatch/normalization runs through the style kernel cascade.
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueProvider = null;
before(() => {
  priorValueProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => adapter);
});
after(() => {
  setValueCoreAdapterProvider(priorValueProvider ?? null);
});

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

// Resolve one declaration per node through the style kernel and decode the
// StyleRecord v2 rev2 extras pack (words 126/127).
function resolveKeywordDeclarations(entries) {
  const rules = entries.map(([prop, value], index) => ({
    selector: `.c${index}`,
    declarations: { [prop]: value },
  }));
  const harness = createKernelTestHarness(rules);
  const nodes = entries.map((_, index) => el('div', { className: `c${index}` }));
  const res = harness.resolveTree(doc(nodes), { viewport: VP });
  return { harness, nodes, res };
}

function optionalExtras(res, node) {
  const row = res.stylesV2.get(node);
  if (!row) return null;
  return decodeStyleRecordV2Strict(row, { gradientRegistrySize: 0 });
}

function extrasOf(harness, res, node) {
  const row = res.stylesV2.get(node);
  assert.ok(row, 'resolved v2 row');
  return decodeStyleRecordV2Strict(row, { gradientRegistrySize: 0 });
}

function isInputInvalid(error) {
  return error instanceof ValueCoreAdapterError
    && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID';
}

// ---------------------------------------------------------------------------
// Constants and exact consumer keyword sets.
// ---------------------------------------------------------------------------

test('m964 mix-blend-mode keyword constants match air-composite M853 blend table', () => {
  // CSS Compositing and Blending Level 1 keyword set (plus the record-only
  // `plus-lighter` group alias, which the cascade validator rejects).
  assert.deepEqual(
    Object.keys(STYLE_V2_REV2_BLEND).filter((kw) => kw !== 'plus-lighter'),
    EXPECTED_BLEND_KEYWORDS,
  );
  assert.equal(STYLE_V2_REV2_BLEND.normal, 0);
  assert.equal(Object.isFrozen(STYLE_V2_REV2_BLEND), true);
  assert.equal(Object.isFrozen(LINEAR_BLEND_ID_BY_MODE), true);
  for (const kw of EXPECTED_BLEND_KEYWORDS) {
    assert.equal(typeof LINEAR_BLEND_ID_BY_MODE[kw], 'number');
    assert.equal(LINEAR_BLEND_ID_BY_MODE[kw], STYLE_V2_REV2_BLEND[kw], 'record code mirrors the blend table id');
    const classified = classifyLayerBlendMode(kw);
    assert.equal(classified.supported, true);
    assert.equal(classified.cssBlendMode, kw);
    assert.equal(adapter.isValidMixBlendMode(kw), true, `adapter accepts ${kw}`);
  }
});

test('m964 isolation and text-decoration constants are frozen and aligned', () => {
  assert.deepEqual(Object.keys(STYLE_V2_REV2_ISOLATION), ['auto', 'isolate']);
  assert.equal(Object.isFrozen(STYLE_V2_REV2_ISOLATION), true);
  assert.equal(STYLE_V2_REV2_ISOLATION.auto, 0);
  assert.equal(STYLE_V2_REV2_ISOLATION.isolate, 1);
  assert.deepEqual(
    Object.keys(STYLE_V2_REV2_TEXT_DECORATION).filter((kw) => kw !== 'mask'),
    ['underline', 'lineThrough'],
  );
  assert.equal(STYLE_V2_REV2_TEXT_DECORATION.underline, 1);
  assert.equal(STYLE_V2_REV2_TEXT_DECORATION.lineThrough, 2);
  assert.equal(Object.isFrozen(STYLE_V2_REV2_TEXT_DECORATION), true);
  // Initial values: isolation auto (code 0) and text-decoration none (no bits).
  assert.equal(adapter.isValidIsolation('auto'), true);
  assert.equal(adapter.isValidIsolation('isolate'), true);
  assert.equal(rev2IsolationCode('auto'), STYLE_V2_REV2_ISOLATION.auto);
  assert.equal(rev2IsolationCode('isolate'), STYLE_V2_REV2_ISOLATION.isolate);
  assert.equal(adapter.isValidTextDecoration('none'), true);
  assert.equal(rev2TextDecorationBits('none'), 0);
});

// ---------------------------------------------------------------------------
// Direct parser / validator unit tests: mix-blend-mode.
// ---------------------------------------------------------------------------

test('m964 parseMixBlendMode accepts all 16 keywords with case/whitespace/!important', () => {
  for (const kw of EXPECTED_BLEND_KEYWORDS) {
    const variants = [
      kw,
      kw.toUpperCase(),
      `  \t${kw.toUpperCase()}\n `,
      `${kw} !important`,
      `${kw.toUpperCase()}!IMPORTANT`,
    ];
    for (const variant of variants) {
      assert.equal(adapter.isValidMixBlendMode(variant), true, `adapter accepts ${JSON.stringify(variant)}`);
      assert.equal(rev2MixBlendModeCode(variant), STYLE_V2_REV2_BLEND[kw], `serializes to ${kw}`);
      assert.equal(adapter.isValidMixBlendMode(rev2MixBlendModeCode(variant) === 0 ? 'normal' : kw), true);
    }
  }
  const { harness, nodes, res } = resolveKeywordDeclarations(
    EXPECTED_BLEND_KEYWORDS.map((kw) => ['mix-blend-mode', kw]),
  );
  try {
    for (let i = 0; i < EXPECTED_BLEND_KEYWORDS.length; i += 1) {
      const kw = EXPECTED_BLEND_KEYWORDS[i];
      // Code 0 is both unset and `normal`, so the decoded keyword is null for normal.
      assert.equal(extrasOf(harness, res, nodes[i]).mixBlendModeKeyword, kw === 'normal' ? null : kw);
    }
  } finally {
    harness.dispose();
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
    assert.equal(adapter.isValidMixBlendMode(text), false, `expected false for ${JSON.stringify(text)}`);
    assert.equal(rev2MixBlendModeCode(text), 0, `expected code 0 for ${JSON.stringify(text)}`);
  }
  assert.equal(adapter.isValidMixBlendMode('screen' + 'x'.repeat(8192)), false);
  assert.equal(adapter.isValidMixBlendMode('x'.repeat(8192)), false);
  assert.equal(adapter.isValidMixBlendMode('screen' + ' '.repeat(8192)), false);
});

test('m964 mix-blend-mode validators never throw on hostile non-string inputs', () => {
  const hostile = hostileValues();
  for (let i = 0; i < hostile.length; i += 1) {
    const bad = hostile[i];
    assert.throws(
      () => adapter.isValidMixBlendMode(bad),
      isInputInvalid,
      `typed INPUT_INVALID for hostile value #${i}`,
    );
    assert.doesNotThrow(() => rev2MixBlendModeCode(bad), `emitter never throws on hostile value #${i}`);
    assert.equal(rev2MixBlendModeCode(bad), 0, `emitter fails closed to code 0 for hostile value #${i}`);
  }
});

test('m964 isValidSideTableMixBlendModeValue dispatches by property name', () => {
  const { harness, nodes, res } = resolveKeywordDeclarations([
    ['mix-blend-mode', 'screen'],
    ['mixBlendMode', 'multiply'],
    [' MIX-BLEND-MODE ', 'overlay'],
    ['mix-blend-mode', 'banana'],
    ['isolation', 'screen'],
    ['', 'screen'],
  ]);
  try {
    assert.equal(extrasOf(harness, res, nodes[0]).mixBlendModeKeyword, 'screen');
    assert.equal(extrasOf(harness, res, nodes[1]).mixBlendModeKeyword, 'multiply');
    assert.equal(extrasOf(harness, res, nodes[2]).mixBlendModeKeyword, 'overlay');
    assert.equal(extrasOf(harness, res, nodes[3]).mixBlendModeKeyword, null);
    assert.equal(extrasOf(harness, res, nodes[4]).mixBlendModeKeyword, null);
    assert.equal(optionalExtras(res, nodes[5])?.mixBlendModeKeyword ?? null, null);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Direct parser / validator unit tests: isolation.
// ---------------------------------------------------------------------------

test('m964 parseIsolation accepts auto and isolate only', () => {
  for (const kw of ['auto', 'isolate']) {
    for (const variant of [kw, kw.toUpperCase(), `  ${kw} !important `]) {
      assert.equal(adapter.isValidIsolation(variant), true, `adapter accepts ${JSON.stringify(variant)}`);
    }
  }
  assert.equal(rev2IsolationCode('auto'), 0);
  assert.equal(rev2IsolationCode('AUTO'), 0);
  assert.equal(rev2IsolationCode('  auto !important '), 0);
  assert.equal(rev2IsolationCode('isolate'), STYLE_V2_REV2_ISOLATION.isolate);
  assert.equal(rev2IsolationCode('ISOLATE'), STYLE_V2_REV2_ISOLATION.isolate);
  assert.equal(rev2IsolationCode('  isolate !important '), STYLE_V2_REV2_ISOLATION.isolate);
  for (const bad of ['', 'none', 'banana', 'isolate auto', 'auto isolate', 'inherit', 'initial', 'unset', 'isolate,auto']) {
    assert.equal(adapter.isValidIsolation(bad), false, `expected false for ${JSON.stringify(bad)}`);
    assert.equal(rev2IsolationCode(bad), 0, `expected code 0 for ${JSON.stringify(bad)}`);
  }
  for (let i = 0; i < hostileValues().length; i += 1) {
    const bad = hostileValues()[i];
    assert.throws(
      () => adapter.isValidIsolation(bad),
      isInputInvalid,
      `typed INPUT_INVALID for hostile value #${i}`,
    );
    assert.doesNotThrow(() => rev2IsolationCode(bad));
    assert.equal(rev2IsolationCode(bad), 0);
  }
  assert.equal(adapter.isValidIsolation('isolate' + 'x'.repeat(8192)), false);

  const { harness, nodes, res } = resolveKeywordDeclarations([
    ['isolation', 'isolate'],
    ['isolation', 'ISOLATE'],
    ['isolation', 'auto'],
    ['isolation', 'none'],
    ['mix-blend-mode', 'isolate'],
  ]);
  try {
    assert.equal(extrasOf(harness, res, nodes[0]).isolationKeyword, 'isolate');
    assert.equal(extrasOf(harness, res, nodes[1]).isolationKeyword, 'isolate');
    assert.equal(extrasOf(harness, res, nodes[2]).isolationKeyword, null, 'auto is the initial value (code 0)');
    assert.equal(extrasOf(harness, res, nodes[3]).isolationKeyword, null);
    assert.equal(optionalExtras(res, nodes[4])?.isolationKeyword ?? null, null);
  } finally {
    harness.dispose();
  }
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
  const { harness, nodes, res } = resolveKeywordDeclarations(
    cases.map(([text]) => ['text-decoration', text]),
  );
  try {
    for (let i = 0; i < cases.length; i += 1) {
      const [text, expectedLines] = cases[i];
      assert.equal(adapter.isValidTextDecoration(text), true, `adapter accepts ${JSON.stringify(text)}`);
      const decoded = extrasOf(harness, res, nodes[i]).textDecoration;
      const expectedBits = (expectedLines.includes('underline') ? 1 : 0)
        | (expectedLines.includes('line-through') ? 2 : 0);
      assert.equal(decoded.bits, expectedBits, `bits for ${JSON.stringify(text)}`);
      assert.equal(rev2TextDecorationBits(text), expectedBits, `emitter bits for ${JSON.stringify(text)}`);
      const expectedKeyword = expectedLines.length === 0 ? null : expectedLines.join(' ');
      assert.equal(decoded.keyword, expectedKeyword, `canonical keyword for ${JSON.stringify(text)}`);
      const expectedRuntime = expectedLines.length === 0 ? null : {
        lines: expectedLines,
        style: 'solid',
        color: null,
        thickness: null,
        offset: null,
      };
      assert.deepEqual(normalizeTextDecoration(decoded.keyword), expectedRuntime);
      if (expectedRuntime !== null) {
        assert.deepEqual(normalizeTextDecoration({ textDecoration: decoded.keyword }), expectedRuntime);
        assert.equal(adapter.isValidTextDecoration(decoded.keyword), true);
      }
    }
  } finally {
    harness.dispose();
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
    assert.equal(adapter.isValidTextDecoration(text), false, `expected false for ${JSON.stringify(text)}`);
    assert.equal(rev2TextDecorationBits(text), 0, `expected no bits for ${JSON.stringify(text)}`);
  }
  assert.equal(adapter.isValidTextDecoration('underline' + 'x'.repeat(8192)), false);
  const hostile = hostileValues();
  for (let i = 0; i < hostile.length; i += 1) {
    const bad = hostile[i];
    assert.throws(
      () => adapter.isValidTextDecoration(bad),
      isInputInvalid,
      `typed INPUT_INVALID for hostile value #${i}`,
    );
    assert.doesNotThrow(() => rev2TextDecorationBits(bad), `emitter never throws on hostile value #${i}`);
    assert.equal(rev2TextDecorationBits(bad), 0, `emitter fails closed to 0 for hostile value #${i}`);
  }
  assert.doesNotThrow(
    () => rev2TextDecorationBits({ get lines() { throw new Error('boom'); } }),
    'emitter ignores hostile getters on record input',
  );
  assert.equal(rev2TextDecorationBits({ get lines() { throw new Error('boom'); } }), 0);

  const { harness, nodes, res } = resolveKeywordDeclarations([
    ['textDecoration', 'underline line-through'],
    ['text-decoration', 'banana'],
    ['text-decoration', 'underline underline'],
    ['mix-blend-mode', 'underline'],
  ]);
  try {
    assert.equal(extrasOf(harness, res, nodes[0]).textDecoration.bits, 3);
    assert.equal(extrasOf(harness, res, nodes[1]).textDecoration.bits, 0);
    assert.equal(extrasOf(harness, res, nodes[2]).textDecoration.bits, 0);
    assert.equal(extrasOf(harness, res, nodes[3]).textDecoration.bits, 0);
    assert.equal(extrasOf(harness, res, nodes[3]).mixBlendModeKeyword, null);
  } finally {
    harness.dispose();
  }
});

// ---------------------------------------------------------------------------
// Kernel integration: stylesheet rules and inline declarations land in the
// StyleRecord v2 rev2 extras pack (words 126/127).
// ---------------------------------------------------------------------------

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
  // The side-records leaf keeps the strict keyword grammar; the style kernel
  // cascade stores the accepted keyword at StyleRecord rev1 word 121.
  assert.equal(parseTextOverflow('banana'), null);
  assert.equal(parseTextOverflow('ellipsis'), 'ellipsis');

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
