/**
 * M621: air-compiler rule table -> StyleResolver.setRules adapter tests.
 * Covers selectorKey->selector, raw->value (+!important rebuild),
 * 0-255 -> 0-1 color rewrite for runtime-unsupported color functions,
 * per-rule skip of runtime-inexpressible selectors, and end-to-end
 * resolution through the real StyleResolver.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  adaptCompilerRulesToResolver,
  adaptExtractorResult,
  isRuntimeUnsupportedColorValue,
} from '../../tools/air-compiler/rule-adapter.mjs';
import { extractRulesFromPage } from '../../tools/air-compiler/css-extract.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { STYLE_U32, readStyleF32 } from '../../src/air-contracts/style-contract.mjs';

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
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const node = makeNode(className);
  const rec = resolver.resolveTree(node, { viewport: { width: 800, height: 600 } }).styles.get(node);
  return [0, 1, 2, 3].map((i) => readStyleF32(rec, STYLE_U32.COLOR_R + i));
}

function compilerRule(overrides = {}) {
  return {
    selectorAst: { type: 'selectorList', selectors: [] },
    selectorKey: '.card',
    specificity: [0, 1, 0],
    media: null,
    supports: null,
    container: null,
    order: 0,
    declarations: [
      { prop: 'color', raw: '#112233', important: false, kind: 'color', normalized: { r: 17, g: 34, b: 51, a: 1 } },
    ],
    ...overrides,
  };
}

test('m621 maps selectorKey to selector and raw to value', () => {
  const { rules, skipped, stats } = adaptCompilerRulesToResolver([compilerRule()]);
  assert.equal(skipped.length, 0);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].selector, '.card');
  assert.deepEqual(rules[0].declarations, [{ prop: 'color', value: '#112233', important: false }]);
  assert.equal(rules[0].media, null);
  assert.equal(rules[0].order, 0);
  assert.equal(rules[0].supports, null);
  assert.equal(rules[0].container, null);
  assert.equal(stats.outputRuleCount, 1);
  assert.equal(stats.declarationCount, 1);
  assert.equal(stats.rewrittenColorCount, 0);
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

test('m621 rewrites runtime-unsupported hsl colors to rgb text from 0-255 channels', () => {
  const { rules, stats } = adaptCompilerRulesToResolver([
    compilerRule({
      selectorKey: '.hsl',
      declarations: [
        { prop: 'color', raw: 'hsl(120, 100%, 25%)', important: false, kind: 'color', normalized: { r: 0, g: 128, b: 0, a: 1 } },
        { prop: 'background-color', raw: 'hsla(240, 100%, 50%, 0.5)', important: false, kind: 'color', normalized: { r: 0, g: 0, b: 255, a: 0.5 } },
      ],
    }),
  ]);
  assert.equal(rules[0].declarations[0].value, 'rgb(0, 128, 0)');
  assert.equal(rules[0].declarations[1].value, 'rgba(0, 0, 255, 0.5)');
  assert.equal(stats.rewrittenColorCount, 2);
});

test('m621 detects runtime-unsupported color functions by name', () => {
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

test('m621 skips selectors the runtime parser cannot express instead of throwing', () => {
  const { rules, skipped, stats } = adaptCompilerRulesToResolver([
    compilerRule({ selectorKey: ':is(.a, .b)', order: 0 }),
    compilerRule({ selectorKey: '.ok', order: 1 }),
    compilerRule({ selectorKey: 'svg|a', order: 2 }),
    compilerRule({ selectorKey: 'li:nth-child(2n+1 of .item)', order: 3 }),
  ]);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].selector, '.ok');
  assert.equal(skipped.length, 3);
  assert.deepEqual(skipped.map((s) => s.selectorKey), [':is(.a, .b)', 'svg|a', 'li:nth-child(2n+1 of .item)']);
  assert.deepEqual(skipped.map((s) => s.order), [0, 2, 3]);
  assert.ok(skipped.every((s) => typeof s.reason === 'string' && s.reason.length > 0));
  assert.equal(stats.skippedRuleCount, 3);
  // The surviving rule feeds setRules without throwing.
  const resolver = new StyleResolver();
  resolver.setRules(rules);
});

test('m621 skips malformed rules and declarations with recorded reasons', () => {
  const { rules, skipped } = adaptCompilerRulesToResolver([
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
});

test('m621 rejects non-array input and malformed extractor results', () => {
  assert.throws(() => adaptCompilerRulesToResolver('nope'), TypeError);
  assert.throws(() => adaptCompilerRulesToResolver(null), TypeError);
  assert.throws(() => adaptExtractorResult(null), TypeError);
  assert.throws(() => adaptExtractorResult({ rules: 'bad' }), TypeError);
  const { rules } = adaptExtractorResult({ rules: [compilerRule()] });
  assert.equal(rules[0].selector, '.card');
});

test('m621 adapted rules resolve colors through StyleResolver (0-1 floats)', () => {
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
  assert.equal(hsl[0], 0);
  assert.ok(Math.abs(hsl[1] - 128 / 255) < 1e-6, `g=${hsl[1]}`);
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
  assert.equal(rules.length, 2);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].selectorKey, ':is(.a, .b)');
  const card = resolveColor(rules, 'card');
  assert.ok(Math.abs(card[0] - 17 / 255) < 1e-6);
  const hsl = resolveColor(rules, 'hsl');
  assert.ok(Math.abs(hsl[1] - 128 / 255) < 1e-6);
});

test('m621 handles large rule tables linearly (1500 rules)', () => {
  const many = [];
  for (let i = 0; i < 1500; i += 1) {
    many.push(compilerRule({
      selectorKey: `.c${i}`,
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
  assert.equal(stats.rewrittenColorCount, 1500);
  assert.ok(elapsed < 5000, `adapter took ${elapsed}ms for 1500 rules`);
});
