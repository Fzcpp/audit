/**
 * M621/M1452: air-compiler rule table -> StyleResolver.setRules adapter tests.
 * Covers direct compiler selectorAst -> resolver AST mapping (no runtime
 * selector string re-tokenization), raw -> value (+!important rebuild),
 * verbatim CSS Color 4 passthrough (native parseColor, no 8-bit rewrite),
 * per-branch skip diagnostics for runtime-inexpressible selectors, and
 * end-to-end resolution through the real StyleResolver.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  adaptCompilerRulesToResolver,
  adaptExtractorResult,
  isKnownSelectorSkipReason,
  isRuntimeUnsupportedColorValue,
  mapCompilerSelectorAstToResolverAst,
} from '../../tools/air-compiler/rule-adapter.mjs';
import { compileSelector } from '../../tools/air-compiler/selector-compile.mjs';
import { extractRulesFromPage } from '../../tools/air-compiler/css-extract.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
test.before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
const parseColor = (text, options) => valueCoreAdapter.parseColor(text, options);

function makeNode(className) {
  return {
    tagName: 'DIV',
    className,
    childNodes: [],
    parentNode: null,
    attributes: {},
  };
}

function resolveColor(rules, className) {
  const resolver = createKernelTestHarness(rules);
  try {
    const node = makeNode(className);
    resolver.resolveTree(node, { viewport: { width: 800, height: 600 } });
    const rec = resolver.getStyleRecordV2(node);
    return [
      readV2F32(rec, STYLE_V2_PAINT_WORD.COLOR_R),
      readV2F32(rec, STYLE_V2_PAINT_WORD.COLOR_G),
      readV2F32(rec, STYLE_V2_PAINT_WORD.COLOR_B),
      readV2F32(rec, STYLE_V2_PAINT_WORD.COLOR_A),
    ];
  } finally {
    resolver.dispose();
  }
}

function compilerRule(overrides = {}) {
  const selectorKey = overrides.selectorKey === undefined ? '.card' : overrides.selectorKey;
  let selectorAst = overrides.selectorAst;
  let specificity = overrides.specificity;
  if (selectorAst === undefined) {
    if (selectorKey.trim()) {
      const compiled = compileSelector(selectorKey);
      selectorAst = compiled.ast;
      if (specificity === undefined) specificity = compiled.specificity;
    } else {
      selectorAst = { type: 'selectorList', selectors: [] };
    }
  }
  if (specificity === undefined) specificity = [0, 0, 0];
  return {
    selectorAst,
    selectorKey,
    specificity,
    media: null,
    supports: null,
    container: null,
    order: 0,
    declarations: [
      { prop: 'color', raw: '#112233', important: false, kind: 'color', normalized: { r: 17, g: 34, b: 51, a: 1 } },
    ],
    ...overrides,
    selectorAst,
  };
}

test('m621 maps selectorKey to a resolver list AST and raw to value', () => {
  const { rules, skipped, stats } = adaptCompilerRulesToResolver([compilerRule()]);
  assert.equal(skipped.length, 0);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].selectorKey, '.card');
  assert.deepEqual(rules[0].selector, {
    kind: 'list',
    selectors: [{
      kind: 'complex',
      parts: [{
        kind: 'compound',
        simples: [{ kind: 'class', name: 'card', specificity: [0, 1, 0] }],
        pseudoElement: null,
        specificity: [0, 1, 0],
      }],
      combinators: [],
      specificity: [0, 1, 0],
      pseudoElement: null,
    }],
    specificity: [0, 1, 0],
    text: '.card',
  });
  assert.deepEqual(rules[0].specificity, [0, 1, 0]);
  assert.deepEqual(rules[0].declarations, [{ prop: 'color', value: '#112233', important: false }]);
  assert.equal(rules[0].media, null);
  assert.equal(rules[0].order, 0);
  assert.equal(rules[0].supports, null);
  assert.equal(rules[0].container, null);
  assert.equal(stats.outputRuleCount, 1);
  assert.equal(stats.declarationCount, 1);
  assert.equal(stats.rewrittenColorCount, 0);
  assert.equal(stats.mappedSelectorAstCount, 1);
  assert.equal(stats.fallbackSelectorParseCount, 0);
});

test('m621 passes media objects through and preserves supports/container metadata', () => {
  const media = { minWidth: 400, maxWidth: 900 };
  const { rules } = adaptCompilerRulesToResolver([
    compilerRule({ media, supports: '(display: grid)', container: 'sidebar (min-width: 400px)' }),
  ]);
  assert.deepEqual(rules[0].media, media);
  assert.equal(rules[0].supports, '(display: grid)');
  assert.equal(rules[0].container, 'sidebar (min-width: 400px)');
});

test('m621 rebuilds !important suffix from the boolean flag', () => {
  const { rules } = adaptCompilerRulesToResolver([
    compilerRule({
      declarations: [
        { prop: 'color', raw: 'red', important: true, kind: 'color', normalized: { r: 255, g: 0, b: 0, a: 1 } },
        { prop: 'display', raw: 'flex !important', important: true, kind: 'enum', normalized: 'flex' },
      ],
    }),
  ]);
  assert.deepEqual(rules[0].declarations[0], { prop: 'color', value: 'red !important', important: true });
  assert.deepEqual(rules[0].declarations[1], { prop: 'display', value: 'flex !important', important: true });
});

test('m1452 passes CSS Color 4 color functions through verbatim (no lossy rgb rewrite)', () => {
  const { rules, stats } = adaptCompilerRulesToResolver([
    compilerRule({
      selectorKey: '.hsl',
      declarations: [
        { prop: 'color', raw: 'hsl(120, 100%, 25%)', important: false, kind: 'color', normalized: { r: 0, g: 128, b: 0, a: 1 } },
        { prop: 'background-color', raw: 'hsla(240, 100%, 50%, 0.5)', important: false, kind: 'color', normalized: { r: 0, g: 0, b: 255, a: 0.5 } },
        { prop: 'border-color', raw: 'oklch(0.5 0.2 180)', important: false, kind: 'color', normalized: { r: 0, g: 131, b: 104, a: 1 } },
      ],
    }),
  ]);
  assert.equal(rules[0].declarations[0].value, 'hsl(120, 100%, 25%)');
  assert.equal(rules[0].declarations[1].value, 'hsla(240, 100%, 50%, 0.5)');
  assert.equal(rules[0].declarations[2].value, 'oklch(0.5 0.2 180)');
  assert.equal(stats.rewrittenColorCount, 0);
  assert.equal(stats.colorFunctionPassthroughCount, 3);
});

test('m621 detects color function syntax by name (legacy export retained)', () => {
  assert.equal(isRuntimeUnsupportedColorValue('hsl(1, 2%, 3%)'), true);
  assert.equal(isRuntimeUnsupportedColorValue(' oklch(0.5 0.1 20) '), true);
  assert.equal(isRuntimeUnsupportedColorValue('color(srgb 1 0 0)'), true);
  assert.equal(isRuntimeUnsupportedColorValue('rgb(1, 2, 3)'), false);
  assert.equal(isRuntimeUnsupportedColorValue('#112233'), false);
  assert.equal(isRuntimeUnsupportedColorValue(null), false);
  assert.equal(isRuntimeUnsupportedColorValue(42), false);
});

test('m621 keeps raw text when normalized color channels are invalid', () => {
  const { rules, stats } = adaptCompilerRulesToResolver([
    compilerRule({
      declarations: [
        { prop: 'color', raw: 'hsl(120, 100%, 25%)', important: false, kind: 'color', normalized: { r: 999, g: 0, b: 0, a: 1 } },
        { prop: 'color', raw: 'lab(50% 10 10)', important: false, kind: 'color', normalized: null },
      ],
    }),
  ]);
  assert.equal(rules[0].declarations[0].value, 'hsl(120, 100%, 25%)');
  assert.equal(rules[0].declarations[1].value, 'lab(50% 10 10)');
  assert.equal(stats.rewrittenColorCount, 0);
});

test('m621/m1452 skips runtime-inexpressible selectors with structured diagnostics instead of throwing', () => {
  const { rules, skipped, diagnostics, stats } = adaptCompilerRulesToResolver([
    compilerRule({ selectorKey: ':lang(en)', order: 0 }),
    compilerRule({ selectorKey: '.ok', order: 1 }),
    compilerRule({ selectorKey: 'svg|a', order: 2 }),
    compilerRule({ selectorKey: '[svg|href]', order: 3 }),
    compilerRule({ selectorKey: '.a:link', order: 4 }),
    compilerRule({ selectorKey: ':dir(ltr)', order: 5 }),
  ]);
  // Type namespace prefixes are representable: the runtime parser drops the
  // prefix, so `svg|a` maps to the type selector `A`.
  assert.deepEqual(rules.map((rule) => rule.selectorKey), ['.ok', 'svg|a']);
  assert.deepEqual(rules[1].selector.selectors[0].parts[0].simples[0], {
    kind: 'type', name: 'A', specificity: [0, 0, 1],
  });
  assert.equal(skipped.length, 4);
  assert.deepEqual(skipped.map((s) => s.selectorKey), [':lang(en)', '[svg|href]', '.a:link', ':dir(ltr)']);
  assert.deepEqual(skipped.map((s) => s.order), [0, 3, 4, 5]);
  assert.ok(skipped.every((s) => isKnownSelectorSkipReason(s.reason)));
  assert.equal(skipped[0].reason, 'unsupported-pseudo-class :lang()');
  assert.equal(skipped[1].reason, 'unsupported-attribute-namespace [svg|href]');
  assert.equal(skipped[2].reason, 'unsupported-pseudo-class :link');
  assert.equal(skipped[3].reason, 'unsupported-pseudo-class :dir()');
  assert.equal(diagnostics.length, 4);
  assert.equal(stats.skippedRuleCount, 4);
  assert.equal(stats.diagnosticCount, 4);
  assert.equal(stats.mappedSelectorAstCount, 6);
  assert.equal(stats.fallbackSelectorParseCount, 0);
  // The surviving rule encodes into the kernel rule table without throwing.
  const resolver = createKernelTestHarness(rules);
  resolver.dispose();
});

test('m1452 drops only unsupported selector-list branches, keeping valid siblings', () => {
  const { rules, skipped, diagnostics, stats } = adaptCompilerRulesToResolver([
    compilerRule({ selectorKey: 'h2, :lang(en)', order: 3 }),
  ]);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].selector.selectors.length, 1);
  assert.equal(rules[0].selector.text, 'h2');
  assert.deepEqual(rules[0].selector.selectors[0].parts[0].simples, [
    { kind: 'type', name: 'H2', specificity: [0, 0, 1] },
  ]);
  assert.equal(skipped.length, 0);
  assert.equal(diagnostics.length, 1);
  assert.deepEqual(diagnostics[0], {
    selectorKey: 'h2, :lang(en)',
    reason: 'unsupported-pseudo-class :lang()',
    order: 3,
    branchIndex: 1,
  });
  assert.equal(stats.outputRuleCount, 1);
  assert.equal(stats.skippedRuleCount, 0);
  assert.equal(stats.droppedBranchCount, 1);
  const resolver = createKernelTestHarness(rules);
  try {
    const node = { nodeType: 1, tagName: 'H2', className: '', childNodes: [], parentNode: null, attributes: {} };
    resolver.resolveTree(node, { viewport: { width: 800, height: 600 } });
    const rec = resolver.getStyleRecordV2(node);
    assert.ok(rec);
  } finally {
    resolver.dispose();
  }
});

test('m1452 maps compiler selectorAst directly without re-parsing selectorKey text', () => {
  // Deliberately inconsistent selectorKey (runtime parser rejects :lang) with
  // a valid compiler AST: the adapter must map the AST, not call the runtime
  // string parser. Only `.ok` is matched, and setRules consumes the AST object.
  const { rules, skipped, stats } = adaptCompilerRulesToResolver([
    compilerRule({ selectorAst: compileSelector('.ok').ast, selectorKey: ':lang(en)' }),
  ]);
  assert.equal(skipped.length, 0);
  assert.equal(stats.mappedSelectorAstCount, 1);
  assert.equal(stats.fallbackSelectorParseCount, 0);
  assert.equal(rules[0].selector.selectors[0].parts[0].simples[0].name, 'ok');
  const resolver = createKernelTestHarness(rules);
  try {
    const ok = { nodeType: 1, tagName: 'DIV', className: 'ok', childNodes: [], parentNode: null, attributes: {} };
    resolver.resolveTree(ok, { viewport: { width: 800, height: 600 } });
    assert.ok(resolver.getStyleRecordV2(ok));
    const miss = { nodeType: 1, tagName: 'DIV', className: 'nope', childNodes: [], parentNode: null, attributes: {} };
    const resolver2 = createKernelTestHarness(rules);
    try {
      resolver2.resolveTree(miss, { viewport: { width: 800, height: 600 } });
      const missRec = resolver2.getStyleRecordV2(miss);
      // UA default color (black) rather than .ok's #112233.
      assert.ok(Math.abs(readV2F32(missRec, STYLE_V2_PAINT_WORD.COLOR_R)) < 1e-6);
    } finally {
      resolver2.dispose();
    }
  } finally {
    resolver.dispose();
  }
});

test('m1452 mapCompilerSelectorAstToResolverAst mirrors runtime AST shapes', () => {
  for (const selectorText of [
    'div.card[data-x="1"]:hover > .child',
    ':is(.a, #b)',
    'div:where(.a, .b)',
    'div:has(> .x, + .y)',
    'li:nth-child(2n of .item)',
    'p:nth-of-type(odd)',
    ':not(.a, #b)',
  ]) {
    const compiled = compileSelector(selectorText);
    const mapped = mapCompilerSelectorAstToResolverAst(compiled.ast, compiled.key);
    assert.equal(mapped.kind, 'list');
    assert.equal(mapped.text, compiled.key);
    assert.deepEqual(mapped.specificity, compiled.specificity, selectorText);
  }
  assert.throws(() => mapCompilerSelectorAstToResolverAst(null), /unsupported-selector-ast/);
  assert.throws(() => mapCompilerSelectorAstToResolverAst({ type: 'selectorList', selectors: [] }), /unsupported-selector-ast/);
});

test('m621 skips malformed rules and declarations with recorded reasons', () => {
  const { rules, skipped, diagnostics } = adaptCompilerRulesToResolver([
    null,
    compilerRule({ selectorKey: '', order: 5 }),
    compilerRule({
      selectorKey: '.x',
      declarations: [null, { prop: '', raw: 'red' }, { prop: 'color', raw: 'red', important: false, kind: 'color', normalized: null }],
    }),
  ]);
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].declarations, [{ prop: 'color', value: 'red', important: false }]);
  assert.equal(skipped.length, 2);
  assert.equal(skipped[0].reason, 'rule is not an object');
  assert.equal(skipped[1].reason, 'missing selectorKey');
  assert.equal(diagnostics.length, 2);
  assert.ok(skipped.every((s) => isKnownSelectorSkipReason(s.reason)));
});

test('m621 rejects non-array input and malformed extractor results', () => {
  assert.throws(() => adaptCompilerRulesToResolver('nope'), TypeError);
  assert.throws(() => adaptCompilerRulesToResolver(null), TypeError);
  assert.throws(() => adaptExtractorResult(null), TypeError);
  assert.throws(() => adaptExtractorResult({ rules: 'bad' }), TypeError);
  const { rules } = adaptExtractorResult({ rules: [compilerRule()] });
  assert.equal(rules[0].selectorKey, '.card');
  assert.equal(rules[0].selector.kind, 'list');
});

test('m621/m1452 adapted rules resolve colors through StyleResolver at native precision', () => {
  const { rules } = adaptCompilerRulesToResolver([
    compilerRule(),
    compilerRule({
      selectorKey: '.hsl',
      order: 1,
      declarations: [
        { prop: 'color', raw: 'hsl(120, 100%, 25%)', important: false, kind: 'color', normalized: { r: 0, g: 128, b: 0, a: 1 } },
      ],
    }),
  ]);
  const hex = resolveColor(rules, 'card');
  assert.ok(Math.abs(hex[0] - 17 / 255) < 1e-6, `r=${hex[0]}`);
  assert.ok(Math.abs(hex[1] - 34 / 255) < 1e-6, `g=${hex[1]}`);
  assert.ok(Math.abs(hex[2] - 51 / 255) < 1e-6, `b=${hex[2]}`);
  assert.equal(hex[3], 1);
  const hsl = resolveColor(rules, 'hsl');
  const expectedHsl = parseColor('hsl(120, 100%, 25%)');
  assert.equal(hsl[0], 0);
  assert.ok(Math.abs(hsl[1] - expectedHsl.g) < 1e-6, `g=${hsl[1]} expected=${expectedHsl.g}`);
  // The old 8-bit rewrite produced 128/255 = 0.50196; native precision is 0.5.
  assert.ok(Math.abs(hsl[1] - 128 / 255) > 1e-4, 'must not be 8-bit quantized');
  assert.equal(hsl[2], 0);
  assert.equal(hsl[3], 1);
});

test('m621 end-to-end: extractRulesFromPage output adapts and resolves', async () => {
  const style = (pairs) => {
    const arr = pairs.map((p) => p[0]);
    arr.getPropertyValue = (prop) => {
      const found = pairs.find((p) => p[0] === prop);
      return found ? found[1] : '';
    };
    arr.getPropertyPriority = () => '';
    arr.item = (i) => arr[i];
    return arr;
  };
  const doc = {
    styleSheets: [{
      cssRules: [
        { type: 1, selectorText: '.card', cssText: '.card{}', style: style([['color', '#112233']]) },
        { type: 1, selectorText: '.hsl', cssText: '.hsl{}', style: style([['color', 'hsl(120, 100%, 25%)']]) },
        { type: 1, selectorText: ':is(.a, .b)', cssText: ':is(.a,.b){}', style: style([['color', 'red']]) },
      ],
    }],
  };
  const evaluateFn = async (fn, arg) => fn({ documentOverride: doc });
  const extracted = await extractRulesFromPage(evaluateFn);
  const { rules, skipped, stats } = adaptExtractorResult(extracted);
  assert.equal(stats.inputRuleCount, 3);
  assert.equal(rules.length, 3);
  assert.equal(skipped.length, 0);
  assert.equal(stats.mappedSelectorAstCount, 3);
  assert.equal(stats.fallbackSelectorParseCount, 0);
  assert.equal(rules[2].selectorKey, ':is(.a, .b)');
  assert.equal(rules[2].selector.selectors[0].parts[0].simples[0].kind, 'pseudo');
  assert.equal(rules[2].selector.selectors[0].parts[0].simples[0].name, 'is');
  const card = resolveColor(rules, 'card');
  assert.ok(Math.abs(card[0] - 17 / 255) < 1e-6);
  const hsl = resolveColor(rules, 'hsl');
  const expectedHsl = parseColor('hsl(120, 100%, 25%)');
  assert.ok(Math.abs(hsl[1] - expectedHsl.g) < 1e-6);
});

test('m621 handles large rule tables linearly (1500 rules)', () => {
  const many = [];
  for (let i = 0; i < 1500; i += 1) {
    many.push(compilerRule({
      selectorKey: `.c${i}`,
      selectorAst: {
        type: 'selectorList',
        selectors: [{
          type: 'complexSelector',
          compounds: [{
            type: 'compoundSelector',
            parts: [{ type: 'class', name: `c${i}` }],
          }],
          combinators: [],
        }],
      },
      order: i,
      declarations: [
        { prop: 'color', raw: `hsl(${i % 360}, 50%, 50%)`, important: false, kind: 'color', normalized: { r: i % 256, g: 0, b: 0, a: 1 } },
        { prop: 'width', raw: '10px', important: false, kind: 'length', normalized: { value: 10, unit: 'px' } },
      ],
    }));
  }
  const started = Date.now();
  const { rules, skipped, stats } = adaptCompilerRulesToResolver(many);
  const elapsed = Date.now() - started;
  assert.equal(skipped.length, 0);
  assert.equal(rules.length, 1500);
  assert.equal(stats.declarationCount, 3000);
  assert.equal(stats.rewrittenColorCount, 0);
  assert.equal(stats.colorFunctionPassthroughCount, 1500);
  assert.equal(stats.mappedSelectorAstCount, 1500);
  assert.equal(stats.fallbackSelectorParseCount, 0);
  assert.ok(elapsed < 5000, `adapter took ${elapsed}ms for 1500 rules`);
});
