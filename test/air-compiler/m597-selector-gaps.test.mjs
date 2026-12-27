import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SelectorCompileError,
  parseSelectorText,
  computeSpecificity,
  serializeSelectorAst,
  compileSelector,
  normalizeMediaQuery,
  normalizeDeclaration,
} from '../../tools/air-compiler/selector-compile.mjs';
import { extractRulesFromPage } from '../../tools/air-compiler/css-extract.mjs';

function makeStyle(entries) {
  const props = entries.map(([prop]) => prop);
  const values = new Map(entries.map(([prop, value]) => [prop, value]));
  const style = {
    length: props.length,
    item(i) {
      return props[i] === undefined ? '' : props[i];
    },
    getPropertyValue(prop) {
      return values.has(prop) ? values.get(prop) : '';
    },
    getPropertyPriority() {
      return '';
    },
  };
  for (let i = 0; i < props.length; i++) style[i] = props[i];
  return style;
}

function makeStyleRule(selectorText, entries, extra) {
  return Object.assign({
    type: 1,
    selectorText,
    style: makeStyle(entries),
    cssText: `${selectorText} { ... }`,
  }, extra || {});
}

function fakeEvaluate(doc) {
  return async (fn, arg) => fn(Object.assign({}, arg || {}, { documentOverride: doc }));
}

function pseudoOf(selectorText) {
  return parseSelectorText(selectorText).selectors[0].compounds[0].parts
    .find((part) => part.type === 'pseudo');
}

test('m597 :is() and :where() parse complex selector lists with probed specificity', () => {
  const isPart = pseudoOf(':is(.a, #b)');
  assert.equal(isPart.name, 'is');
  assert.equal(isPart.arg.type, 'complex-selector-list');
  assert.equal(isPart.arg.selectors.length, 2);
  assert.equal(isPart.arg.selectors[0].type, 'complexSelector');
  assert.deepEqual(computeSpecificity(parseSelectorText(':is(.a, #b)')), [1, 0, 0]);
  assert.deepEqual(computeSpecificity(parseSelectorText('div:where(.a, #b)')), [0, 0, 1]);
  assert.deepEqual(computeSpecificity(parseSelectorText(':is(div > .a)')), [0, 1, 1]);
  assert.deepEqual(computeSpecificity(parseSelectorText(':is(:not(.a))')), [0, 1, 0]);
  assert.equal(compileSelector(':is(div>.a,#b)').key, ':is(div > .a, #b)');
  assert.equal(compileSelector('div:where(.a)').key, 'div:where(.a)');
});

test('m597 :has() parses relative selector lists with anchors', () => {
  const child = pseudoOf('div:has(> .x)');
  assert.equal(child.name, 'has');
  assert.equal(child.arg.type, 'relative-selector-list');
  assert.equal(child.arg.selectors[0].anchor, '>');
  assert.equal(child.arg.selectors[0].selector.type, 'complexSelector');
  assert.equal(pseudoOf('div:has(.x)').arg.selectors[0].anchor, ' ');
  assert.equal(pseudoOf('div:has(+ .x)').arg.selectors[0].anchor, '+');
  assert.equal(pseudoOf('div:has(~ .x)').arg.selectors[0].anchor, '~');
  assert.deepEqual(computeSpecificity(parseSelectorText('div:has(> .x)')), [0, 1, 1]);
  assert.deepEqual(computeSpecificity(parseSelectorText(':has(#a, .b)')), [1, 0, 0]);
  assert.equal(compileSelector('div:has(>.x,.y)').key, 'div:has(> .x, .y)');
  assert.equal(compileSelector('div:has(.x)').key, 'div:has(.x)');
  assert.throws(() => parseSelectorText(':has(:has(.x))'), SelectorCompileError);
  assert.throws(() => parseSelectorText(':has()'), SelectorCompileError);
  assert.throws(() => parseSelectorText(':has(>)'), SelectorCompileError);
});

test('m597 :nth-of-type/:nth-last-of-type and of S grammar', () => {
  const ofType = pseudoOf('p:nth-of-type(2n)');
  assert.deepEqual(ofType.arg, { type: 'an-plus-b', a: 2, b: 0, raw: 'even' });
  const lastOfType = pseudoOf('p:nth-last-of-type(2)');
  assert.deepEqual(lastOfType.arg, { type: 'an-plus-b', a: 0, b: 2, raw: '2' });
  const ofList = pseudoOf('li:nth-child(2n of .x)');
  assert.equal(ofList.arg.a, 2);
  assert.equal(ofList.arg.b, 0);
  assert.equal(ofList.arg.of.length, 1);
  assert.equal(ofList.arg.of[0].type, 'complexSelector');
  assert.equal(ofList.arg.raw, 'even of .x');
  assert.equal(pseudoOf('li:nth-last-child(2 of .item)').arg.of.length, 1);
  assert.equal(pseudoOf('p:nth-of-type(odd of .x)').arg.raw, 'odd of .x');
  assert.equal(pseudoOf('li:nth-child(2n of div.item)').arg.of.length, 1);
  assert.equal(compileSelector('li:nth-child(2n of .x)').key, 'li:nth-child(even of .x)');
  assert.deepEqual(computeSpecificity(parseSelectorText('li:nth-child(2n of .x)')), [0, 2, 1]);
  assert.throws(() => parseSelectorText('li:nth-child(2n of)'), SelectorCompileError);
  assert.throws(() => parseSelectorText('li:nth-child(of .x)'), SelectorCompileError);
});

test('m597 :lang() and :dir() parse with validation', () => {
  const lang = pseudoOf(':lang(en)');
  assert.equal(lang.name, 'lang');
  assert.deepEqual(lang.arg, { type: 'lang-list', languages: ['en'] });
  assert.deepEqual(pseudoOf(':lang(en, fr)').arg.languages, ['en', 'fr']);
  assert.deepEqual(pseudoOf(':lang("en-US")').arg.languages, ['en-US']);
  assert.deepEqual(computeSpecificity(parseSelectorText(':lang(en)')), [0, 1, 0]);
  assert.equal(compileSelector(':lang(en,fr)').key, ':lang(en, fr)');
  const dir = pseudoOf(':dir(rtl)');
  assert.deepEqual(dir.arg, { type: 'dir', value: 'rtl' });
  assert.deepEqual(pseudoOf(':dir(LTR)').arg, { type: 'dir', value: 'ltr' });
  assert.equal(compileSelector(':dir(rtl)').key, ':dir(rtl)');
  assert.throws(() => parseSelectorText(':dir(up)'), SelectorCompileError);
  assert.throws(() => parseSelectorText(':lang()'), SelectorCompileError);
  assert.throws(() => parseSelectorText(':lang(en,)'), SelectorCompileError);
});

test('m597 identifier escapes decode into names', () => {
  const classPart = parseSelectorText(String.raw`.a\:b`).selectors[0].compounds[0].parts[0];
  assert.deepEqual(classPart, { type: 'class', name: 'a:b' });
  const idPart = parseSelectorText(String.raw`#a\31 23`).selectors[0].compounds[0].parts[0];
  assert.deepEqual(idPart, { type: 'id', name: 'a123' });
  const digitStart = parseSelectorText(String.raw`.\31 23`).selectors[0].compounds[0].parts[0];
  assert.deepEqual(digitStart, { type: 'class', name: '123' });
  const typePart = parseSelectorText(String.raw`\--x`).selectors[0].compounds[0].parts[0];
  assert.deepEqual(typePart, { type: 'type', name: '--x' });
  assert.throws(() => parseSelectorText('.1a'), SelectorCompileError);
  assert.throws(() => parseSelectorText('.a\\\n'), SelectorCompileError);
  const customCase = parseSelectorText('.Foo\\:Bar').selectors[0].compounds[0].parts[0];
  assert.equal(customCase.name, 'Foo:Bar');
});

test('m597 namespaces parse on type, universal and attribute selectors', () => {
  assert.deepEqual(
    parseSelectorText('*|div').selectors[0].compounds[0].parts[0],
    { type: 'type', name: 'div', namespace: '*' },
  );
  assert.deepEqual(
    parseSelectorText('svg|a').selectors[0].compounds[0].parts[0],
    { type: 'type', name: 'a', namespace: 'svg' },
  );
  assert.deepEqual(
    parseSelectorText('|div').selectors[0].compounds[0].parts[0],
    { type: 'type', name: 'div', namespace: '' },
  );
  assert.deepEqual(
    parseSelectorText('*|*').selectors[0].compounds[0].parts[0],
    { type: 'universal', namespace: '*' },
  );
  assert.deepEqual(
    parseSelectorText('[svg|href]').selectors[0].compounds[0].parts[0],
    { type: 'attr', name: 'href', op: null, value: null, insensitive: false, namespace: 'svg' },
  );
  assert.deepEqual(
    parseSelectorText('[*|href="x"]').selectors[0].compounds[0].parts[0],
    { type: 'attr', name: 'href', op: '=', value: 'x', insensitive: false, namespace: '*' },
  );
  assert.equal(compileSelector('svg|a').key, 'svg|a');
  assert.equal(compileSelector('*|div').key, '*|div');
  assert.equal(compileSelector('|div').key, '|div');
  assert.equal(compileSelector('[svg|href]').key, '[svg|href]');
  assert.deepEqual(computeSpecificity(parseSelectorText('svg|a')), [0, 0, 1]);
  assert.throws(() => parseSelectorText('*|'), SelectorCompileError);
  assert.throws(() => parseSelectorText('.a|b'), SelectorCompileError);
});

test('m597 serialize round-trips the new selector forms', () => {
  const cases = [
    ':is(.a, #b)',
    'div:where(.a)',
    'div:has(> .x)',
    'div:has(.a, .b)',
    ':has(+ .x)',
    'p:nth-of-type(2n)',
    'p:nth-last-of-type(odd of .x)',
    'li:nth-child(2n of .x)',
    ':lang(en, fr)',
    ':dir(rtl)',
    '*|div',
    'svg|a',
    '|div',
    '[svg|href]',
    String.raw`.a\:b`,
    String.raw`.\31 23`,
    String.raw`.a\.b`,
    String.raw`#a\31 23`,
    ':is(div > .a, span)',
  ];
  for (const selectorText of cases) {
    const ast = parseSelectorText(selectorText);
    const serialized = serializeSelectorAst(ast);
    const reparsed = parseSelectorText(serialized);
    assert.deepEqual(reparsed, ast, `round-trip mismatch for ${selectorText}`);
    assert.equal(serializeSelectorAst(reparsed), serialized);
  }
});

test('m597 :not() argument restrictions stay intact alongside new forms', () => {
  assert.throws(() => parseSelectorText(':not(:is(.a))'), SelectorCompileError);
  assert.throws(() => parseSelectorText(':not(.a .b)'), SelectorCompileError);
  assert.throws(() => parseSelectorText(':not(:not(.a))'), SelectorCompileError);
  const part = pseudoOf(':not(.a, #b)');
  assert.equal(part.name, 'not');
  assert.equal(part.arg.type, 'simple-selector-list');
});

test('m597 normalizeMediaQuery parses MQ4 range features', () => {
  assert.deepEqual(normalizeMediaQuery('(width >= 600px)'), { minWidth: 600 });
  assert.deepEqual(normalizeMediaQuery('(width <= 900px)'), { maxWidth: 900 });
  assert.deepEqual(normalizeMediaQuery('(600px <= width)'), { minWidth: 600 });
  assert.deepEqual(normalizeMediaQuery('(900px >= width)'), { maxWidth: 900 });
  assert.deepEqual(normalizeMediaQuery('(600px <= width <= 900px)'), { minWidth: 600, maxWidth: 900 });
  assert.deepEqual(normalizeMediaQuery('(height > 400px)'), { minHeight: 400 });
  assert.deepEqual(normalizeMediaQuery('(400px < height < 900px)'), { minHeight: 400, maxHeight: 900 });
  assert.deepEqual(normalizeMediaQuery('(width = 800px)'), { minWidth: 800, maxWidth: 800 });
  assert.deepEqual(
    normalizeMediaQuery('screen and (width >= 600px) and (max-width: 900px)'),
    { minWidth: 600, maxWidth: 900 },
  );
  // Non-px operands stay unsupported rather than silently dropped.
  assert.deepEqual(normalizeMediaQuery('(width >= 37.5em)'), { unsupported: ['(width >= 37.5em)'] });
  assert.deepEqual(
    normalizeMediaQuery('(600px <= width <= 900px) and (orientation: landscape)'),
    { minWidth: 600, maxWidth: 900, unsupported: ['(orientation: landscape)'] },
  );
});

test('m597 normalizeMediaQuery range edges: null, empty, mixed, contradictory', () => {
  assert.equal(normalizeMediaQuery(null), null);
  assert.equal(normalizeMediaQuery(undefined), null);
  assert.equal(normalizeMediaQuery(''), null);
  assert.deepEqual(normalizeMediaQuery({}), { unsupported: ['[object Object]'] });
  assert.deepEqual(normalizeMediaQuery(600), { unsupported: ['600'] });
  // Contradictory chained range keeps min > max (unsatisfiable, never matches).
  assert.deepEqual(normalizeMediaQuery('(900px <= width <= 600px)'), { minWidth: 900, maxWidth: 600 });
  // Same-direction chain is invalid MQ4 and stays unsupported.
  assert.deepEqual(
    normalizeMediaQuery('(600px <= width >= 900px)'),
    { unsupported: ['(600px <= width >= 900px)'] },
  );
});

test('m597 normalizeDeclaration converts oklch/oklab to clamped sRGB', () => {
  assert.deepEqual(normalizeDeclaration('color', 'oklch(0.627955 0.257683 29.233885)').normalized, {
    r: 255, g: 0, b: 0, a: 1,
  });
  assert.deepEqual(normalizeDeclaration('color', 'oklch(1 0 0)').normalized, { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'oklch(0 0 0)').normalized, { r: 0, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'oklch(0.5 0 0)').normalized, { r: 99, g: 99, b: 99, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'oklch(0.5999 0 0)').normalized, { r: 128, g: 128, b: 128, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'oklab(1 0 0)').normalized, { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'oklab(0 0 0)').normalized, { r: 0, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'oklch(60% 0 0)').normalized, { r: 128, g: 128, b: 128, a: 1 });
  assert.deepEqual(
    normalizeDeclaration('background-color', 'oklch(0.5 0 0 / 50%)').normalized,
    { r: 99, g: 99, b: 99, a: 0.5 },
  );
  // Negative chroma is not valid oklch; gray-equivalent via achromatic is covered above.
  assert.equal(normalizeDeclaration('color', 'oklch(nope 0 0)').kind, 'other');
  assert.equal(normalizeDeclaration('color', 'oklch(0.5 0)').kind, 'other');
  assert.equal(normalizeDeclaration('color', 'oklab(0.5, 0.1, -0.1)').kind, 'other');
});

test('m597 normalizeDeclaration converts lab/lch and color(srgb)', () => {
  assert.deepEqual(normalizeDeclaration('color', 'lab(100% 0 0)').normalized, { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'lab(0% 0 0)').normalized, { r: 0, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'lab(50% 0 0)').normalized, { r: 119, g: 119, b: 119, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'lab(53.585% 0 0)').normalized, { r: 128, g: 128, b: 128, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'lch(100% 0 0)').normalized, { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'color(srgb 1 0 0)').normalized, { r: 255, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'color(srgb 100% 0% 0%)').normalized, { r: 255, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'color(srgb 0.5 0.5 0.5)').normalized, { r: 128, g: 128, b: 128, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'color(srgb-linear 1 0 0)').normalized, { r: 255, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'color(srgb 1 0 0 / 0.5)').normalized, { r: 255, g: 0, b: 0, a: 0.5 });
  assert.equal(normalizeDeclaration('color', 'lab(50 0 0)').kind, 'other');
  assert.equal(normalizeDeclaration('color', 'color(display-p3 1 0 0)').kind, 'other');
});

test('m597 normalizeDeclaration keeps modern length units and calc/var honest', () => {
  assert.deepEqual(normalizeDeclaration('width', '10svw').normalized, { value: 10, unit: 'svw' });
  assert.deepEqual(normalizeDeclaration('width', '2ch').normalized, { value: 2, unit: 'ch' });
  assert.deepEqual(normalizeDeclaration('width', '3vmin').normalized, { value: 3, unit: 'vmin' });
  assert.deepEqual(normalizeDeclaration('width', '1in').normalized, { value: 1, unit: 'in' });
  assert.deepEqual(normalizeDeclaration('width', '2.5rem').normalized, { value: 2.5, unit: 'rem' });
  // Functional values stay other/null at compile time (runtime resolver
  // evaluates calc/var from the preserved raw value).
  for (const value of ['calc(100% - 4px)', 'var(--w)', 'min(10px, 5%)', 'clamp(1rem, 2vw, 2rem)']) {
    const result = normalizeDeclaration('width', value);
    assert.equal(result.kind, 'other', value);
    assert.equal(result.normalized, null, value);
    assert.equal(result.raw, value, value);
  }
  assert.equal(normalizeDeclaration('opacity', 'var(--o, 0.5)').kind, 'other');
});

test('m597 normalizeDeclaration edge matrix for new colors and units', () => {
  assert.equal(normalizeDeclaration(null, null).kind, 'other');
  assert.equal(normalizeDeclaration('color', undefined).kind, 'other');
  assert.equal(normalizeDeclaration('color', '').kind, 'other');
  assert.equal(normalizeDeclaration(42, 42).kind, 'unit');
  assert.equal(normalizeDeclaration(new Map(), new Set()).kind, 'other');
  assert.equal(normalizeDeclaration({}, []).kind, 'other');
  assert.equal(normalizeDeclaration('color', 'oklch(').kind, 'other');
  assert.equal(normalizeDeclaration('width', '10').kind, 'other');
  assert.equal(normalizeDeclaration('width', '10zz').kind, 'other');
});

test('m597 extractRulesFromPage records supports and container conditions', async () => {
  const supportsRule = {
    type: 12,
    conditionText: '(display: grid)',
    cssRules: [makeStyleRule('.grid', [['display', 'grid']])],
  };
  const containerRule = {
    type: 14,
    name: 'sidebar',
    conditionText: '(min-width: 400px)',
    cssRules: [makeStyleRule('.card', [['width', '50%']])],
  };
  const nestedSupports = {
    type: 12,
    conditionText: '(display: flex)',
    cssRules: [{
      type: 12,
      conditionText: '(gap: 1rem)',
      cssRules: [makeStyleRule('.nested', [['display', 'flex']])],
    }],
  };
  const mediaInSupports = {
    type: 12,
    conditionText: '(color: red)',
    cssRules: [{
      type: 4,
      media: { mediaText: 'screen and (min-width: 600px)' },
      cssRules: [makeStyleRule('.both', [['color', 'red']])],
    }],
  };
  const doc = {
    styleSheets: [{
      href: 'cond.css',
      cssRules: [
        supportsRule,
        containerRule,
        nestedSupports,
        mediaInSupports,
        makeStyleRule('.plain', [['color', 'blue']]),
      ],
    }],
  };
  const data = await extractRulesFromPage(fakeEvaluate(doc));
  assert.deepEqual(
    data.rules.map((rule) => rule.selectorKey),
    ['.grid', '.card', '.nested', '.both', '.plain'],
  );
  assert.equal(data.rules[0].supports, '(display: grid)');
  assert.equal(data.rules[0].container, null);
  assert.equal(data.rules[1].container, 'sidebar (min-width: 400px)');
  assert.equal(data.rules[1].supports, null);
  assert.equal(data.rules[2].supports, '((display: flex)) and ((gap: 1rem))');
  assert.equal(data.rules[3].supports, '(color: red)');
  assert.deepEqual(data.rules[3].media, { minWidth: 600 });
  assert.equal(data.rules[4].supports, null);
  assert.equal(data.rules[4].container, null);
});

test('m597 bulk guard: 1500 new-form compiles stay fast', () => {
  const started = performance.now();
  let checksum = 0;
  for (let i = 0; i < 1500; i++) {
    const compiled = compileSelector(':is(div.card, #main):has(> .child):nth-child(2n of .item)');
    checksum += compiled.specificity[0] + compiled.specificity[1] + compiled.specificity[2];
    const media = normalizeMediaQuery('(600px <= width <= 900px)');
    checksum += media.minWidth + media.maxWidth;
    const decl = normalizeDeclaration('color', 'oklch(0.627955 0.257683 29.233885)');
    checksum += decl.normalized.r;
    const unit = normalizeDeclaration('width', '10svw');
    checksum += unit.normalized.value;
  }
  assert.ok(checksum > 0);
  assert.ok(performance.now() - started < 3000);
});
