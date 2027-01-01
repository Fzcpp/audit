/**
 * M1452: deterministic precompiled-rules binary codec tests.
 * Covers lossless round-trip (all resolver AST node kinds + media shapes +
 * diagnostics + selector buckets), byte determinism, strict schema validation,
 * truncated/mutated/oversized-length fuzz (clean RangeError/TypeError), the
 * browser/wx purity contract on module source, and StyleResolver consumption
 * with zero selector string tokenization.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  PRECOMPILED_RULES_MAGIC,
  PRECOMPILED_RULES_VERSION,
  encodePrecompiledRules,
  decodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import { mapCompilerSelectorAstToResolverAst } from '../../tools/air-compiler/rule-adapter.mjs';
import { compileSelector } from '../../tools/air-compiler/selector-compile.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';

function mappedAst(selectorText) {
  if (selectorText === '::before') return parseSelectorList(selectorText);
  const compiled = compileSelector(selectorText);
  return mapCompilerSelectorAstToResolverAst(compiled.ast, compiled.key);
}

function makeRule(selectorText, overrides = {}) {
  const selector = overrides.selector !== undefined ? overrides.selector : mappedAst(selectorText);
  return {
    selector,
    selectorKey: selectorText,
    declarations: [
      { prop: 'color', value: 'lab(50% 10 10)', important: false },
      { prop: 'background-color', value: 'oklch(0.5 0.2 180)', important: true },
    ],
    media: null,
    specificity: selector.specificity.slice(),
    order: 0,
    supports: null,
    container: null,
    ...overrides,
  };
}

function richTable() {
  const selectors = [
    'div.card[data-x="1"]:hover > .child',
    '#main + span ~ p:nth-child(2n of .item)',
    ':is(.a, #b):where(.c)',
    'div:not(.a, #b)',
    'section:has(> .x, + .y)',
    'li:nth-last-of-type(odd of .row)',
    'a[href^="https" i][data-k~="v"][lang|="en"][name$="z"][title*="q"][role="button"]',
    '*',
    'svg|a',
    '::before',
  ];
  const rules = selectors.map((selectorText, index) => makeRule(selectorText, {
    order: index,
    media: index === 0
      ? '(min-width: 600px) and (max-width: 900px)'
      : (index === 1 ? { minWidth: 600, maxWidth: 900, minHeight: 0, maxHeight: 1000 } : null),
    supports: index === 0 ? '(display: grid)' : null,
    container: index === 1 ? 'sidebar (min-width: 400px)' : null,
  }));
  // UTF-16 edge coverage: emoji plus a lone surrogate survive exactly.
  rules.push(makeRule('.unicode', {
    order: 10.5,
    declarations: [
      { prop: '--label', value: 'greeting \u{1F30D} \uD800 tail', important: false },
      { prop: 'content', value: '"\\1F30D"', important: true },
    ],
    media: { minHeight: 400 },
  }));
  return {
    version: PRECOMPILED_RULES_VERSION,
    rules,
    diagnostics: [
      { selectorKey: ':lang(en)', reason: 'unsupported-pseudo-class :lang()', order: 0, branchIndex: 0 },
      { selectorKey: null, reason: 'rule is not an object', order: 1.5 },
      { reason: 'missing selectorKey' },
      { selectorKey: 'x', reason: 'invalid-selector bad syntax', order: null },
    ],
    selectorBuckets: [
      { key: '.card', ruleIndices: [0, 2] },
      { key: 'div', ruleIndices: [] },
      { key: '[data-x="1"]', ruleIndices: [10] },
      { key: '', ruleIndices: [] },
    ],
  };
}

test('m1452 round-trip deep equality for full table (AST, media, diagnostics, buckets)', () => {
  const table = richTable();
  const bytes = encodePrecompiledRules(table);
  assert.ok(bytes instanceof Uint8Array);
  assert.deepEqual([...bytes.subarray(0, 4)], [...PRECOMPILED_RULES_MAGIC]);
  const decoded = decodePrecompiledRules(bytes);
  assert.deepEqual(decoded, table);
  // ArrayBuffer input is accepted too.
  const fromBuffer = decodePrecompiledRules(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  assert.deepEqual(fromBuffer, table);
  // Decoded AST nodes are plain kind-discriminated resolver AST nodes.
  assert.equal(decoded.rules[0].selector.kind, 'list');
  assert.equal(decoded.rules[0].selector.selectors[0].kind, 'complex');
  assert.equal(decoded.rules[0].selector.selectors[0].parts[0].kind, 'compound');
  assert.equal(decoded.rules[0].selector.selectors[0].parts[0].simples[0].kind, 'type');
  assert.equal(decoded.rules[0].selector.selectors[0].parts[0].simples[0].name, 'DIV');
});

test('m1452 encode is deterministic across repeated encodes and key orders', () => {
  const table = richTable();
  const first = encodePrecompiledRules(table);
  const second = encodePrecompiledRules(table);
  assert.deepEqual(first, second);
  // Re-encoding the decoded table is byte-identical.
  const third = encodePrecompiledRules(decodePrecompiledRules(first));
  assert.deepEqual(third, first);
  // Rebuild rules with reversed property insertion order: bytes stay identical.
  const reordered = {
    selectorBuckets: table.selectorBuckets,
    diagnostics: table.diagnostics,
    rules: table.rules.map((rule) => {
      const out = {};
      for (const key of Object.keys(rule).reverse()) out[key] = rule[key];
      return out;
    }),
    version: table.version,
  };
  assert.deepEqual(encodePrecompiledRules(reordered), first);
});

test('m1452 optional table fields keep their presence on decode', () => {
  const rule = makeRule('.a');
  const minimal = { rules: [rule] };
  const decoded = decodePrecompiledRules(encodePrecompiledRules(minimal));
  assert.deepEqual(decoded, { version: 1, rules: [rule] });
  assert.equal('diagnostics' in decoded, false);
  assert.equal('selectorBuckets' in decoded, false);
  const withEmpty = { version: 1, rules: [rule], diagnostics: [], selectorBuckets: [] };
  assert.deepEqual(decodePrecompiledRules(encodePrecompiledRules(withEmpty)), withEmpty);
});

function minimalEncoded() {
  const selector = mappedAst('.a');
  return encodePrecompiledRules({
    rules: [{
      selector,
      declarations: [{ prop: 'color', value: 'red', important: false }],
      media: null,
      specificity: [0, 1, 0],
      order: 0,
    }],
  });
}

test('m1452 minimal layout offsets are stable (corruption anchors)', () => {
  const bytes = minimalEncoded();
  assert.equal(bytes[16], 1, 'list tag');
  assert.equal(bytes[41], 2, 'complex tag');
  assert.equal(bytes[59], 3, 'compound tag');
  assert.equal(bytes[77], 7, 'class simple tag');
});

test('m1452 rejects bad magic, version, flags and trailing bytes with RangeError', () => {
  const bytes = minimalEncoded();
  const badMagic = bytes.slice();
  badMagic[0] = 0x00;
  assert.throws(() => decodePrecompiledRules(badMagic), RangeError);
  const badVersion = bytes.slice();
  new DataView(badVersion.buffer).setUint32(4, 2, true);
  assert.throws(() => decodePrecompiledRules(badVersion), RangeError);
  const badFlags = bytes.slice();
  new DataView(badFlags.buffer).setUint32(8, 0x80, true);
  assert.throws(() => decodePrecompiledRules(badFlags), RangeError);
  const trailing = new Uint8Array(bytes.length + 1);
  trailing.set(bytes);
  assert.throws(() => decodePrecompiledRules(trailing), RangeError);
});

test('m1452 rejects corrupt AST node kinds with TypeError', () => {
  const bytes = minimalEncoded();
  const badListTag = bytes.slice();
  badListTag[16] = 99;
  assert.throws(() => decodePrecompiledRules(badListTag), TypeError);
  const badSimpleTag = bytes.slice();
  badSimpleTag[77] = 99;
  assert.throws(() => decodePrecompiledRules(badSimpleTag), TypeError);
});

test('m1452 oversized length fields throw RangeError before allocation', () => {
  const bytes = minimalEncoded();
  const hugeRuleCount = bytes.slice();
  new DataView(hugeRuleCount.buffer).setUint32(12, 0xffffffff, true);
  assert.throws(() => decodePrecompiledRules(hugeRuleCount), RangeError);
  const hugeTextLength = bytes.slice();
  new DataView(hugeTextLength.buffer).setUint32(29, 0xffffffff, true);
  assert.throws(() => decodePrecompiledRules(hugeTextLength), RangeError);
  const hugeSelectorCount = bytes.slice();
  new DataView(hugeSelectorCount.buffer).setUint32(37, 0xffffffff, true);
  assert.throws(() => decodePrecompiledRules(hugeSelectorCount), RangeError);
});

test('m1452 every proper truncation throws a clean RangeError/TypeError', () => {
  const bytes = minimalEncoded();
  for (let length = 0; length < bytes.length; length += 1) {
    const slice = bytes.subarray(0, length);
    try {
      decodePrecompiledRules(slice);
      assert.fail(`truncated decode at ${length}/${bytes.length} unexpectedly succeeded`);
    } catch (err) {
      assert.ok(
        err instanceof RangeError || err instanceof TypeError,
        `truncation at ${length} threw ${err && err.constructor && err.constructor.name}: ${err && err.message}`,
      );
    }
  }
});

test('m1452 deterministic single-byte mutation fuzz yields only clean errors or valid tables', () => {
  const bytes = minimalEncoded();
  let state = 0x12345678;
  const nextRandom = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
  let decodedOk = 0;
  let rejected = 0;
  for (let round = 0; round < 120; round += 1) {
    const mutated = bytes.slice();
    const offset = nextRandom() % mutated.length;
    mutated[offset] = nextRandom() & 0xff;
    try {
      const table = decodePrecompiledRules(mutated);
      assert.equal(table.version, 1);
      assert.ok(Array.isArray(table.rules));
      decodedOk += 1;
    } catch (err) {
      assert.ok(
        err instanceof RangeError || err instanceof TypeError,
        `mutation at ${offset} threw ${err && err.constructor && err.constructor.name}: ${err && err.message}`,
      );
      rejected += 1;
    }
  }
  assert.equal(decodedOk + rejected, 120);
  assert.ok(rejected > 0, 'some mutations must be rejected');
});

test('m1452 decode rejects non-buffer inputs and encode rejects malformed tables', () => {
  assert.throws(() => decodePrecompiledRules(null), TypeError);
  assert.throws(() => decodePrecompiledRules('APR1'), TypeError);
  assert.throws(() => decodePrecompiledRules({}), TypeError);
  const rule = makeRule('.a');
  assert.throws(() => encodePrecompiledRules(null), TypeError);
  assert.throws(() => encodePrecompiledRules({ version: 2, rules: [] }), RangeError);
  assert.throws(() => encodePrecompiledRules({ rules: 'nope' }), TypeError);
  assert.throws(() => encodePrecompiledRules({ rules: [{ ...rule, selector: '.a' }] }), TypeError);
  assert.throws(() => encodePrecompiledRules({ rules: [{ ...rule, specificity: [1, 2] }] }), TypeError);
  assert.throws(() => encodePrecompiledRules({ rules: [{ ...rule, media: { minWidth: 1, foo: 2 } }] }), TypeError);
  assert.throws(() => encodePrecompiledRules({ rules: [{ ...rule, order: Number.NaN }] }), TypeError);
  assert.throws(() => encodePrecompiledRules({ rules: [rule], diagnostics: 'nope' }), TypeError);
  assert.throws(
    () => encodePrecompiledRules({ rules: [rule], selectorBuckets: [{ key: '.a', ruleIndices: [3] }] }),
    RangeError,
  );
  const badPseudo = makeRule('.a');
  badPseudo.selector.selectors[0].parts[0].simples = [{ kind: 'pseudo', name: 'bogus', specificity: [0, 1, 0] }];
  assert.throws(() => encodePrecompiledRules({ rules: [badPseudo] }), TypeError);
  const badAttr = makeRule('.a');
  badAttr.selector.selectors[0].parts[0].simples = [
    { kind: 'attr', name: 'x', op: '??', value: 'v', caseInsensitive: false, specificity: [0, 1, 0] },
  ];
  assert.throws(() => encodePrecompiledRules({ rules: [badAttr] }), TypeError);
});

test('m1452 module source is pure JS (no node: imports, no TextEncoder/TextDecoder)', () => {
  const url = new URL('../../tools/air-compiler/precompiled-rules.mjs', import.meta.url);
  const source = readFileSync(url, 'utf8');
  assert.equal(source.includes('\r'), false, 'module must use LF line endings');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\bfrom\s+['"]node:/.test(code), false, 'no node: imports');
  assert.equal(/\bimport\s*\(/.test(code), false, 'no dynamic imports');
  assert.equal(/\brequire\s*\(/.test(code), false, 'no require');
  assert.equal(/\bTextEncoder\b/.test(code), false, 'no TextEncoder');
  assert.equal(/\bTextDecoder\b/.test(code), false, 'no TextDecoder');
  assert.equal(/\bBuffer\b/.test(code), false, 'no Node Buffer');
  assert.equal(/\bprocess\b/.test(code), false, 'no Node process');
});

test('m1452 decoded rules resolve through the style kernel with zero selector string tokenization', () => {
  const selector = mappedAst('.target[data-on="1"]:not(.off)');
  const table = {
    version: 1,
    rules: [{
      selector,
      selectorKey: '.target[data-on="1"]:not(.off)',
      declarations: [{ prop: 'color', value: 'hsl(120, 100%, 25%)', important: false }],
      media: null,
      specificity: selector.specificity.slice(),
      order: 0,
    }],
  };
  const decoded = decodePrecompiledRules(encodePrecompiledRules(table));
  const rule = decoded.rules[0];
  assert.equal(typeof rule.selector, 'object');
  assert.equal(typeof rule.selectorKey, 'string');
  // AST-only: drop every metadata string field, poison the AST `text` with
  // a selector the runtime parser rejects, and install throwing getters for
  // any string selector property the resolve path must never read. The APR1
  // encoder probes the optional `selectorKey` metadata once per encode (two
  // encodes below); any read beyond those encoder probes throws, and the
  // final read-count assertion pins that the resolution path read zero.
  let selectorKeyReads = 0;
  const astOnly = {
    selector: { ...rule.selector, text: ':lang(en)' },
    declarations: rule.declarations,
    media: rule.media,
    specificity: rule.specificity,
    order: rule.order,
  };
  Object.defineProperty(astOnly, 'selectorKey', {
    get() {
      selectorKeyReads += 1;
      if (selectorKeyReads > 2) throw new Error('selector string field read');
      return undefined;
    },
    enumerable: false,
  });
  Object.defineProperty(astOnly, 'selectorText', {
    get() { throw new Error('selector string field read'); },
    enumerable: false,
  });
  const resolver = createKernelTestHarness(encodePrecompiledRules({ version: 1, rules: [astOnly] }));
  try {
    const match = {
      nodeType: 1,
      tagName: 'DIV',
      className: 'target',
      attributes: { 'data-on': '1' },
      childNodes: [],
      parentNode: null,
    };
    resolver.resolveTree(match, { viewport: { width: 800, height: 600 } });
    const matchRow = resolver.getStyleRecordV2(match);
    assert.ok(Math.abs(readV2F32(matchRow, STYLE_V2_PAINT_WORD.COLOR_G) - 0.5) < 1e-6);
    const miss = {
      nodeType: 1,
      tagName: 'DIV',
      className: 'target off',
      attributes: { 'data-on': '1' },
      childNodes: [],
      parentNode: null,
    };
    const resolver2 = createKernelTestHarness(encodePrecompiledRules({ version: 1, rules: [astOnly] }));
    try {
      resolver2.resolveTree(miss, { viewport: { width: 800, height: 600 } });
      const missRow = resolver2.getStyleRecordV2(miss);
      assert.ok(Math.abs(readV2F32(missRow, STYLE_V2_PAINT_WORD.COLOR_G)) < 1e-6, 'non-matching element keeps initial color green channel');
    } finally {
      resolver2.dispose();
    }
  } finally {
    resolver.dispose();
  }
  assert.equal(selectorKeyReads, 2, 'only the two APR1 encoder probes may read selectorKey');
});
