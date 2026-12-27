import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SelectorCompileError,
  parseSelectorText,
  computeSpecificity,
  serializeSelectorAst,
  compileSelector,
  normalizeMediaQuery,
  normalizeDeclaration,
} from '../../tools/air-compiler/selector-compile.mjs';
import { extractRulesFromPage, extractFontFaceRules } from '../../tools/air-compiler/css-extract.mjs';

function makeStyle(entries) {
  const props = entries.map(([prop]) => prop);
  const values = new Map(entries.map(([prop, value, priority]) => [prop, { value, priority: priority || '' }]));
  const style = {
    length: props.length,
    item(i) {
      return props[i] === undefined ? '' : props[i];
    },
    getPropertyValue(prop) {
      const entry = values.get(prop);
      return entry ? entry.value : '';
    },
    getPropertyPriority(prop) {
      const entry = values.get(prop);
      return entry ? entry.priority : '';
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

function makeMediaRule(mediaText, cssRules) {
  return { type: 4, media: { mediaText }, cssRules };
}

function makeSupportsRule(conditionText, cssRules) {
  return { type: 12, conditionText, cssRules };
}

function makeLayerRule(name, cssRules) {
  return { type: 15, name, cssRules };
}

function makeSheet(rules, href) {
  return { href: href || 'inline.css', cssRules: rules };
}

function makeCrossOriginSheet(href) {
  const sheet = { href: href || 'https://cdn.example/cross.css' };
  Object.defineProperty(sheet, 'cssRules', {
    enumerable: false,
    get() {
      const err = new Error('Blocked a frame with origin from accessing a cross-origin frame');
      err.name = 'SecurityError';
      throw err;
    },
  });
  return sheet;
}

function fakeEvaluate(doc) {
  return async (fn, arg) => fn(Object.assign({}, arg || {}, { documentOverride: doc }));
}

function buildFakeDocument() {
  const sheet1 = makeSheet([
    makeStyleRule('body', [['color', '#112233'], ['--Accent', 'RED']]),
    makeMediaRule('screen and (min-width: 600px)', [
      makeStyleRule('.card, #main .card', [['display', 'FLEX'], ['opacity', '0.5']]),
      makeStyleRule('a:hover', [['color', 'rgb(255, 0, 0)'], ['text-decoration', 'none', 'important']]),
    ]),
    makeSupportsRule('(display: grid)', [
      makeStyleRule('.grid', [['display', 'grid']]),
    ]),
    makeLayerRule('base', [
      makeStyleRule('.layer', [['padding', '4px 8px']]),
    ]),
    makeStyleRule('.parent', [['margin', '0']], {
      cssRules: [
        makeStyleRule('&:hover', [['color', 'white']]),
        makeStyleRule('.child', [['width', '10px']]),
      ],
    }),
  ]);
  const sheet2 = makeSheet([
    makeStyleRule(':has(.x)', [['color', 'red']]),
    makeStyleRule('a::before', [['color', 'blue']]),
    makeStyleRule(':has(:has(.x))', [['color', 'pink']]),
    makeStyleRule('li:nth-child(2n + 1)', [['width', 'calc(100% - 4px)']]),
    makeStyleRule('[data-x="y" i]', [['display', 'block']]),
  ], 'second.css');
  return { styleSheets: [sheet1, makeCrossOriginSheet(), sheet2] };
}

test('parseSelectorText parses compound selectors with type, id, class, attr and pseudo parts', () => {
  const ast = parseSelectorText('div#app.card[data-x~="a" i]:hover > .child');
  assert.equal(ast.type, 'selectorList');
  assert.equal(ast.selectors.length, 1);
  const complex = ast.selectors[0];
  assert.equal(complex.type, 'complexSelector');
  assert.equal(complex.compounds.length, 2);
  assert.deepEqual(complex.combinators, [{ type: 'combinator', value: '>' }]);
  assert.deepEqual(complex.compounds[0], {
    type: 'compoundSelector',
    parts: [
      { type: 'type', name: 'div' },
      { type: 'id', name: 'app' },
      { type: 'class', name: 'card' },
      { type: 'attr', name: 'data-x', op: '~=', value: 'a', insensitive: true },
      { type: 'pseudo', name: 'hover', arg: null },
    ],
  });
  assert.deepEqual(complex.compounds[1], {
    type: 'compoundSelector',
    parts: [{ type: 'class', name: 'child' }],
  });
});

test('parseSelectorText parses universal selector and selector lists', () => {
  const ast = parseSelectorText('*, .a, #b');
  assert.equal(ast.type, 'selectorList');
  assert.equal(ast.selectors.length, 3);
  assert.deepEqual(ast.selectors[0].compounds[0].parts, [{ type: 'universal' }]);
  assert.deepEqual(ast.selectors[1].compounds[0].parts, [{ type: 'class', name: 'a' }]);
  assert.deepEqual(ast.selectors[2].compounds[0].parts, [{ type: 'id', name: 'b' }]);
  assert.deepEqual(ast.selectors[0].combinators, []);
});

test('parseSelectorText parses all four combinators', () => {
  const ast = parseSelectorText('.a .b > .c + .d ~ .e');
  const complex = ast.selectors[0];
  assert.equal(complex.compounds.length, 5);
  assert.deepEqual(complex.combinators, [
    { type: 'combinator', value: ' ' },
    { type: 'combinator', value: '>' },
    { type: 'combinator', value: '+' },
    { type: 'combinator', value: '~' },
  ]);
  const compact = parseSelectorText('.a>.b+.c~.d').selectors[0];
  assert.deepEqual(compact.combinators.map((c) => c.value), ['>', '+', '~']);
  assert.equal(compact.compounds.length, 4);
});

test('parseSelectorText parses attribute operators and case-insensitive flag', () => {
  assert.deepEqual(parseSelectorText('[disabled]').selectors[0].compounds[0].parts[0], {
    type: 'attr', name: 'disabled', op: null, value: null, insensitive: false,
  });
  assert.deepEqual(parseSelectorText('[type="text"]').selectors[0].compounds[0].parts[0], {
    type: 'attr', name: 'type', op: '=', value: 'text', insensitive: false,
  });
  assert.deepEqual(parseSelectorText("[title='a b' i]").selectors[0].compounds[0].parts[0], {
    type: 'attr', name: 'title', op: '=', value: 'a b', insensitive: true,
  });
  assert.deepEqual(parseSelectorText('[lang|="en"]').selectors[0].compounds[0].parts[0], {
    type: 'attr', name: 'lang', op: '|=', value: 'en', insensitive: false,
  });
  assert.deepEqual(parseSelectorText('[href^="https"]').selectors[0].compounds[0].parts[0], {
    type: 'attr', name: 'href', op: '^=', value: 'https', insensitive: false,
  });
  assert.deepEqual(parseSelectorText('[href$=".pdf"]').selectors[0].compounds[0].parts[0], {
    type: 'attr', name: 'href', op: '$=', value: '.pdf', insensitive: false,
  });
  assert.deepEqual(parseSelectorText('[title*="foo" s]').selectors[0].compounds[0].parts[0], {
    type: 'attr', name: 'title', op: '*=', value: 'foo', insensitive: false,
  });
  assert.deepEqual(parseSelectorText('[data-a=plain]').selectors[0].compounds[0].parts[0], {
    type: 'attr', name: 'data-a', op: '=', value: 'plain', insensitive: false,
  });
});

test('parseSelectorText parses simple pseudo classes', () => {
  const ast = parseSelectorText(':hover:active:focus:disabled:checked:first-child:last-child');
  const names = ast.selectors[0].compounds[0].parts.map((part) => part.name);
  assert.deepEqual(names, ['hover', 'active', 'focus', 'disabled', 'checked', 'first-child', 'last-child']);
  for (const part of ast.selectors[0].compounds[0].parts) {
    assert.equal(part.type, 'pseudo');
    assert.equal(part.arg, null);
  }
});

test('parseSelectorText parses :nth-child An+B formulas', () => {
  const cases = [
    ['odd', 2, 1, 'odd'],
    ['even', 2, 0, 'even'],
    ['3', 0, 3, '3'],
    ['2n+1', 2, 1, 'odd'],
    ['2n + 1', 2, 1, 'odd'],
    ['-n+3', -1, 3, '-n+3'],
    ['n', 1, 0, 'n'],
    ['2n-1', 2, -1, '2n-1'],
    ['4n', 4, 0, '4n'],
    ['+n', 1, 0, 'n'],
    ['-2n+5', -2, 5, '-2n+5'],
  ];
  for (const [formula, a, b, raw] of cases) {
    const part = parseSelectorText(`li:nth-child(${formula})`).selectors[0].compounds[0].parts[1];
    assert.equal(part.type, 'pseudo');
    assert.equal(part.name, 'nth-child');
    assert.deepEqual(part.arg, { type: 'an-plus-b', a, b, raw });
  }
  const lastPart = parseSelectorText('li:nth-last-child(2)').selectors[0].compounds[0].parts[1];
  assert.equal(lastPart.name, 'nth-last-child');
  assert.deepEqual(lastPart.arg, { type: 'an-plus-b', a: 0, b: 2, raw: '2' });
});

test('parseSelectorText parses :not() simple selector list', () => {
  const part = parseSelectorText(':not(.a, #b, [disabled], :hover)').selectors[0].compounds[0].parts[0];
  assert.equal(part.type, 'pseudo');
  assert.equal(part.name, 'not');
  assert.equal(part.arg.type, 'simple-selector-list');
  assert.equal(part.arg.selectors.length, 4);
  assert.deepEqual(part.arg.selectors[0].parts, [{ type: 'class', name: 'a' }]);
  assert.deepEqual(part.arg.selectors[1].parts, [{ type: 'id', name: 'b' }]);
  assert.deepEqual(part.arg.selectors[2].parts, [
    { type: 'attr', name: 'disabled', op: null, value: null, insensitive: false },
  ]);
  assert.deepEqual(part.arg.selectors[3].parts, [{ type: 'pseudo', name: 'hover', arg: null }]);
});

test('parseSelectorText rejects invalid selectors with positioned SelectorCompileError', () => {
  const invalid = [
    '', '   ', '.a,', 'a >', '.a > > .b', 'a[href', 'a[href="x]', 'a::before',
    ':not(.a .b)', ':not(:not(.a))', ':not()', ':not(.a, )', 'a:nth-child(foo)', 'a:nth-child()',
    'a:nth-child', '> .a', 'a..b', 'a +', 'a[b!=c]', ':unknown-pseudo', ':not(:is(.a))',
    '*div', 'a > , .b',
  ];
  for (const selectorText of invalid) {
    assert.throws(
      () => parseSelectorText(selectorText),
      (err) => {
        assert.ok(err instanceof SelectorCompileError, `expected SelectorCompileError for ${JSON.stringify(selectorText)}`);
        assert.equal(err.name, 'SelectorCompileError');
        assert.equal(typeof err.position, 'number');
        assert.ok(Number.isInteger(err.position));
        assert.ok(err.position >= 0 && err.position <= selectorText.length, `position out of range for ${JSON.stringify(selectorText)}`);
        assert.equal(err.selectorText, selectorText);
        return true;
      },
    );
  }
  assert.throws(() => parseSelectorText('a::before'), (err) => err.position === 1);
  assert.throws(() => parseSelectorText('a >'), (err) => err.position === 2);
  assert.throws(() => parseSelectorText(''), (err) => err.position === 0);
  assert.throws(() => parseSelectorText('.a,'), (err) => err.position === 2);
  assert.throws(() => parseSelectorText(42), SelectorCompileError);
});

test('computeSpecificity handles base selector types', () => {
  assert.deepEqual(computeSpecificity(parseSelectorText('*')), [0, 0, 0]);
  assert.deepEqual(computeSpecificity(parseSelectorText('div')), [0, 0, 1]);
  assert.deepEqual(computeSpecificity(parseSelectorText('.a')), [0, 1, 0]);
  assert.deepEqual(computeSpecificity(parseSelectorText('#main')), [1, 0, 0]);
  assert.deepEqual(computeSpecificity(parseSelectorText('[disabled]')), [0, 1, 0]);
  assert.deepEqual(computeSpecificity(parseSelectorText(':hover')), [0, 1, 0]);
});

test('computeSpecificity sums compound and complex selectors', () => {
  assert.deepEqual(computeSpecificity(parseSelectorText('div#main.card.active[data-x="1"]:hover')), [1, 4, 1]);
  assert.deepEqual(computeSpecificity(parseSelectorText('.a .b > .c')), [0, 3, 0]);
  assert.deepEqual(computeSpecificity(parseSelectorText('#a > #b + #c ~ #d')), [4, 0, 0]);
});

test('computeSpecificity handles :not() and :nth-child()', () => {
  assert.deepEqual(computeSpecificity(parseSelectorText(':not(.a, #b)')), [1, 0, 0]);
  assert.deepEqual(computeSpecificity(parseSelectorText('div:not(.a)')), [0, 1, 1]);
  assert.deepEqual(computeSpecificity(parseSelectorText(':not(*)')), [0, 0, 0]);
  assert.deepEqual(computeSpecificity(parseSelectorText('li:nth-child(2n+1)')), [0, 1, 1]);
});

test('computeSpecificity returns max for selector lists', () => {
  assert.deepEqual(computeSpecificity(parseSelectorText('.a, #b div')), [1, 0, 1]);
  assert.deepEqual(computeSpecificity(parseSelectorText('div.card, #main .card:hover')), [1, 2, 0]);
  assert.deepEqual(computeSpecificity({ type: 'universal' }), [0, 0, 0]);
  assert.throws(() => computeSpecificity(null), SelectorCompileError);
  assert.throws(() => computeSpecificity({ type: 'mystery' }), SelectorCompileError);
});

test('serializeSelectorAst round-trips through parseSelectorText', () => {
  const cases = [
    'div > .a + #b ~ [data-x="y" i]:not(.c, .d):nth-child(2n+1)',
    'ul li:first-child, a[href^="https"]:focus',
    '*',
    '[disabled]',
    '[type=text]',
    "[title='a\"b']",
    'li:nth-child(odd)',
    'li:nth-child(3)',
    'li:nth-child(-n+3)',
    '.a>.b+.c~.d',
    '.a .b',
    ':not(div.a, #b[href])',
  ];
  for (const selectorText of cases) {
    const ast = parseSelectorText(selectorText);
    const serialized = serializeSelectorAst(ast);
    const reparsed = parseSelectorText(serialized);
    assert.deepEqual(reparsed, ast, `round-trip mismatch for ${selectorText}`);
    assert.equal(serializeSelectorAst(reparsed), serialized);
  }
});

test('serializeSelectorAst canonicalizes attribute quoting and nth formulas', () => {
  assert.equal(serializeSelectorAst(parseSelectorText('[type=text]')), '[type="text"]');
  assert.equal(serializeSelectorAst(parseSelectorText('DIV')), 'div');
  assert.equal(serializeSelectorAst(parseSelectorText('li:nth-child(2n + 1)')), 'li:nth-child(odd)');
  assert.equal(serializeSelectorAst(parseSelectorText('.a>.b   .c')), '.a > .b .c');
  assert.equal(serializeSelectorAst(parseSelectorText(':not(#a,.b)')), ':not(#a, .b)');
  assert.equal(serializeSelectorAst(parseSelectorText('.a,   .b')), '.a, .b');
  assert.equal(serializeSelectorAst({ type: 'combinator', value: '>' }), ' > ');
  assert.equal(serializeSelectorAst({ type: 'combinator', value: ' ' }), ' ');
  assert.throws(() => serializeSelectorAst(null), SelectorCompileError);
  assert.throws(() => serializeSelectorAst({ type: 'pseudo', name: 'x', arg: { type: 'weird' } }), SelectorCompileError);
});

test('compileSelector returns JSON-serializable deterministic output', () => {
  const compiled = compileSelector('div.card, #main .card:hover');
  assert.deepEqual(compiled.specificity, [1, 2, 0]);
  assert.equal(compiled.key, 'div.card, #main .card:hover');
  assert.equal(compiled.ast.type, 'selectorList');
  assert.deepEqual(JSON.parse(JSON.stringify(compiled)), compiled);
  const again = compileSelector('div.card, #main .card:hover');
  assert.deepEqual(again, compiled);
  const other = compileSelector('div.card');
  assert.notEqual(other.key, compiled.key);
  assert.deepEqual(other.specificity, [0, 1, 1]);
});

test('compileSelector throws SelectorCompileError on invalid input', () => {
  assert.throws(() => compileSelector('a::after'), (err) => err instanceof SelectorCompileError && err.position === 1);
  assert.throws(() => compileSelector(':has(:has(.b))'), SelectorCompileError);
  // :has() is supported since M597: anchor + complex argument, counted at
  // the specificity of its most specific argument selector.
  assert.equal(compileSelector('a:has(.b)').key, 'a:has(.b)');
  assert.deepEqual(compileSelector('a:has(.b)').specificity, [0, 1, 1]);
});

test('normalizeMediaQuery treats empty/all/screen as match-all null', () => {
  assert.equal(normalizeMediaQuery(''), null);
  assert.equal(normalizeMediaQuery('   '), null);
  assert.equal(normalizeMediaQuery(null), null);
  assert.equal(normalizeMediaQuery(undefined), null);
  assert.equal(normalizeMediaQuery('all'), null);
  assert.equal(normalizeMediaQuery('screen'), null);
  assert.equal(normalizeMediaQuery('ONLY SCREEN'), null);
  assert.equal(normalizeMediaQuery('only all'), null);
});

test('normalizeMediaQuery parses min-width and max-width px constraints', () => {
  assert.deepEqual(normalizeMediaQuery('screen and (min-width: 768px)'), { minWidth: 768 });
  assert.deepEqual(normalizeMediaQuery('(max-width: 480.5px)'), { maxWidth: 480.5 });
  assert.deepEqual(normalizeMediaQuery('screen and (min-width: 600px) and (max-width: 900px)'), { minWidth: 600, maxWidth: 900 });
  assert.deepEqual(normalizeMediaQuery('all and (min-width: 0px)'), { minWidth: 0 });
  assert.deepEqual(normalizeMediaQuery('(min-width: 600px)'), { minWidth: 600 });
  assert.deepEqual(normalizeMediaQuery('screen and (MAX-WIDTH: 320PX)'), { maxWidth: 320 });
});

test('normalizeMediaQuery intersects repeated min-width/max-width constraints', () => {
  assert.deepEqual(normalizeMediaQuery('(min-width: 800px) and (min-width: 600px)'), { minWidth: 800 });
  assert.deepEqual(normalizeMediaQuery('(min-width: 600px) and (min-width: 800px)'), { minWidth: 800 });
  assert.deepEqual(normalizeMediaQuery('(max-width: 600px) and (max-width: 800px)'), { maxWidth: 600 });
  assert.deepEqual(normalizeMediaQuery('(max-width: 800px) and (max-width: 600px)'), { maxWidth: 600 });
  assert.deepEqual(normalizeMediaQuery('(min-width: 600px) and screen and (max-width: 900px)'), {
    minWidth: 600,
    maxWidth: 900,
  });
  assert.deepEqual(normalizeMediaQuery('(min-width: 600px) and only screen and (max-width: 800px) and (max-width: 900px)'), {
    minWidth: 600,
    maxWidth: 800,
  });
});

test('normalizeMediaQuery handles media query lists', () => {
  assert.equal(normalizeMediaQuery('screen, print'), null);
  assert.deepEqual(normalizeMediaQuery('(min-width: 600px), (min-width: 600px)'), { minWidth: 600 });
  assert.deepEqual(normalizeMediaQuery('(min-width: 600px), (min-width: 900px)'), {
    unsupported: ['(min-width: 600px), (min-width: 900px)'],
  });
});

test('normalizeMediaQuery marks unsupported media types and features', () => {
  assert.deepEqual(normalizeMediaQuery('print'), { unsupported: ['print'] });
  assert.deepEqual(normalizeMediaQuery('(orientation: landscape)'), { unsupported: ['(orientation: landscape)'] });
  assert.deepEqual(normalizeMediaQuery('not screen'), { unsupported: ['not screen'] });
  assert.deepEqual(normalizeMediaQuery('screen and (min-width: 600px) and (orientation: landscape)'), {
    minWidth: 600,
    unsupported: ['(orientation: landscape)'],
  });
  assert.deepEqual(normalizeMediaQuery('print and (min-width: 600px)'), {
    minWidth: 600,
    unsupported: ['print'],
  });
  assert.deepEqual(normalizeMediaQuery('(prefers-reduced-motion: reduce)'), {
    unsupported: ['(prefers-reduced-motion: reduce)'],
  });
});

test('normalizeMediaQuery marks malformed or non-px constraints unsupported', () => {
  assert.deepEqual(normalizeMediaQuery('screen and (min-width: 50em)'), { unsupported: ['(min-width: 50em)'] });
  assert.deepEqual(normalizeMediaQuery('screen and (min-width)'), { unsupported: ['(min-width)'] });
  // MQ4 range syntax is supported since M597.
  assert.deepEqual(normalizeMediaQuery('screen and (width >= 600px)'), { minWidth: 600 });
  assert.deepEqual(normalizeMediaQuery('screen and (min-width: -10px)'), { unsupported: ['(min-width: -10px)'] });
  assert.deepEqual(normalizeMediaQuery(123), { unsupported: ['123'] });
});

test('normalizeDeclaration parses hex colors', () => {
  assert.deepEqual(normalizeDeclaration('color', '#ABC'), {
    prop: 'color', raw: '#ABC', kind: 'color', normalized: { r: 170, g: 187, b: 204, a: 1 },
  });
  assert.deepEqual(normalizeDeclaration('background-color', '#11223344').normalized, {
    r: 17, g: 34, b: 51, a: Math.round((68 / 255) * 10000) / 10000,
  });
  assert.deepEqual(normalizeDeclaration('border-top-color', '#f008').normalized, {
    r: 255, g: 0, b: 0, a: Math.round((136 / 255) * 10000) / 10000,
  });
  assert.equal(normalizeDeclaration('color', '#AB').kind, 'other');
  assert.deepEqual(normalizeDeclaration('border-color', '#fff'), {
    prop: 'border-color', raw: '#fff', kind: 'color', normalized: { r: 255, g: 255, b: 255, a: 1 },
  });
  const multiColor = normalizeDeclaration('border-color', 'red blue');
  assert.equal(multiColor.kind, 'shorthand');
  assert.equal(multiColor.normalized, 'red blue');
});

test('normalizeDeclaration parses rgb/rgba colors', () => {
  assert.deepEqual(normalizeDeclaration('color', 'rgb(255, 0, 128)').normalized, { r: 255, g: 0, b: 128, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'rgba(0, 255, 0, .25)').normalized, { r: 0, g: 255, b: 0, a: 0.25 });
  assert.deepEqual(normalizeDeclaration('color', 'rgb(10 20 30 / 50%)').normalized, { r: 10, g: 20, b: 30, a: 0.5 });
  assert.deepEqual(normalizeDeclaration('color', 'rgb(100%, 0%, 50%)').normalized, { r: 255, g: 0, b: 128, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'rgba( 1 , 2 , 3 , 0.5 )').normalized, { r: 1, g: 2, b: 3, a: 0.5 });
  assert.equal(normalizeDeclaration('color', 'rgb(1, 2)').kind, 'other');
  assert.equal(normalizeDeclaration('color', 'rgb(1, 2, 3, 4, 5)').kind, 'other');
});

test('normalizeDeclaration parses transparent and named colors', () => {
  assert.deepEqual(normalizeDeclaration('color', 'transparent').normalized, { r: 0, g: 0, b: 0, a: 0 });
  assert.deepEqual(normalizeDeclaration('color', 'WHITE').normalized, { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'rebeccapurple').normalized, { r: 102, g: 51, b: 153, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'tomato').normalized, { r: 255, g: 99, b: 71, a: 1 });
  assert.deepEqual(normalizeDeclaration('fill', 'black').normalized, { r: 0, g: 0, b: 0, a: 1 });
});

test('normalizeDeclaration rejects unknown color values as other', () => {
  const result = normalizeDeclaration('color', 'currentcolor');
  assert.equal(result.kind, 'other');
  assert.equal(result.normalized, null);
  assert.equal(result.raw, 'currentcolor');
  assert.equal(normalizeDeclaration('color', 'notacolor').kind, 'other');
  assert.equal(normalizeDeclaration('color', 'notacolor').raw, 'notacolor');
});

test('normalizeDeclaration parses length values with units and keywords', () => {
  assert.deepEqual(normalizeDeclaration('width', '100px'), {
    prop: 'width', raw: '100px', kind: 'length', normalized: { value: 100, unit: 'px' },
  });
  assert.deepEqual(normalizeDeclaration('height', '1.5rem').normalized, { value: 1.5, unit: 'rem' });
  assert.deepEqual(normalizeDeclaration('font-size', '2EM').normalized, { value: 2, unit: 'em' });
  assert.deepEqual(normalizeDeclaration('margin-left', '50%').normalized, { value: 50, unit: '%' });
  assert.deepEqual(normalizeDeclaration('width', '10vw').normalized, { value: 10, unit: 'vw' });
  assert.deepEqual(normalizeDeclaration('height', '3vh').normalized, { value: 3, unit: 'vh' });
  assert.deepEqual(normalizeDeclaration('left', '-4.5px').normalized, { value: -4.5, unit: 'px' });
  assert.deepEqual(normalizeDeclaration('width', 'auto'), {
    prop: 'width', raw: 'auto', kind: 'length', normalized: { value: null, unit: 'auto' },
  });
  assert.deepEqual(normalizeDeclaration('max-width', 'NONE').normalized, { value: null, unit: 'none' });
  assert.deepEqual(normalizeDeclaration('top', '0px').normalized, { value: 0, unit: 'px' });
});

test('normalizeDeclaration parses unitless numbers and zero lengths', () => {
  assert.deepEqual(normalizeDeclaration('opacity', '0.5'), {
    prop: 'opacity', raw: '0.5', kind: 'unit', normalized: { value: 0.5, unit: '' },
  });
  assert.deepEqual(normalizeDeclaration('z-index', '10').normalized, { value: 10, unit: '' });
  assert.deepEqual(normalizeDeclaration('flex-grow', '1').normalized, { value: 1, unit: '' });
  assert.deepEqual(normalizeDeclaration('line-height', '1.25').normalized, { value: 1.25, unit: '' });
  assert.deepEqual(normalizeDeclaration('font-weight', '700').normalized, { value: 700, unit: '' });
  assert.deepEqual(normalizeDeclaration('font-weight', 'BOLD').normalized, { value: 700, unit: '' });
  assert.deepEqual(normalizeDeclaration('font-weight', 'normal').normalized, { value: 400, unit: '' });
  assert.deepEqual(normalizeDeclaration('order', '-1').normalized, { value: -1, unit: '' });
  assert.deepEqual(normalizeDeclaration('width', '0'), {
    prop: 'width', raw: '0', kind: 'length', normalized: { value: 0, unit: '' },
  });
});

test('normalizeDeclaration normalizes enum properties to lowercase keywords', () => {
  const expectations = [
    ['display', ' FLEX ', 'flex'],
    ['position', 'Absolute', 'absolute'],
    ['overflow', 'HIDDEN   AUTO', 'hidden auto'],
    ['overflow-x', 'scroll', 'scroll'],
    ['flex-direction', 'column-reverse', 'column-reverse'],
    ['flex-wrap', 'WRAP', 'wrap'],
    ['align-items', 'center', 'center'],
    ['align-self', 'stretch', 'stretch'],
    ['justify-content', 'space-between', 'space-between'],
    ['text-align', 'CENTER', 'center'],
    ['white-space', 'nowrap', 'nowrap'],
    ['text-transform', 'UPPERCASE', 'uppercase'],
    ['visibility', 'hidden', 'hidden'],
    ['pointer-events', 'NONE', 'none'],
    ['box-sizing', 'border-box', 'border-box'],
    ['cursor', 'pointer', 'pointer'],
    ['user-select', 'none', 'none'],
    ['object-fit', 'cover', 'cover'],
  ];
  for (const [prop, rawValue, expected] of expectations) {
    const result = normalizeDeclaration(prop, rawValue);
    assert.equal(result.kind, 'enum', `${prop} should be enum`);
    assert.equal(result.normalized, expected, `${prop} normalized`);
    assert.equal(result.raw, rawValue);
  }
  const invalid = normalizeDeclaration('display', '123px');
  assert.equal(invalid.kind, 'other');
  assert.equal(invalid.normalized, null);
});

test('normalizeDeclaration normalizes shorthand values and strips semicolons/important', () => {
  const margin = normalizeDeclaration('margin', '  0   auto ; ');
  assert.equal(margin.kind, 'shorthand');
  assert.equal(margin.normalized, '0 auto');
  assert.equal(margin.raw, '  0   auto ; ');
  assert.equal(normalizeDeclaration('padding', '1px   2px;').normalized, '1px 2px');
  assert.equal(normalizeDeclaration('border', '1px  solid  #000').normalized, '1px solid #000');
  const background = normalizeDeclaration('background', '#fff !important');
  assert.equal(background.kind, 'shorthand');
  assert.equal(background.normalized, '#fff');
  assert.equal(normalizeDeclaration('font-family', '"Inter",  sans-serif').normalized, '"Inter", sans-serif');
  assert.equal(normalizeDeclaration('font-family', '"Inter",  sans-serif').kind, 'shorthand');
  assert.equal(normalizeDeclaration('text-decoration', 'none').normalized, 'none');
  const colorImportant = normalizeDeclaration('color', '#fff !important');
  assert.equal(colorImportant.kind, 'color');
  assert.deepEqual(colorImportant.normalized, { r: 255, g: 255, b: 255, a: 1 });
  assert.equal(colorImportant.raw, '#fff !important');
});

test('normalizeDeclaration handles quoted strings and custom properties', () => {
  const content = normalizeDeclaration('content', '  "hello world"  ');
  assert.equal(content.kind, 'string');
  assert.equal(content.normalized, 'hello world');
  assert.equal(content.raw, '  "hello world"  ');
  assert.equal(normalizeDeclaration('content', "'it\\'s'").normalized, "it's");
  const custom = normalizeDeclaration('--Accent', '  #ABC  ');
  assert.equal(custom.prop, '--Accent');
  assert.equal(custom.kind, 'other');
  assert.equal(custom.normalized, '#ABC');
  assert.equal(normalizeDeclaration('--gap', ' 4px   8px ').normalized, '4px 8px');
  assert.equal(normalizeDeclaration('', '#fff').kind, 'other');
  assert.equal(normalizeDeclaration('color', '   ').kind, 'other');
});

test('normalizeDeclaration marks unsupported functions and CSS-wide keywords as other', () => {
  const cases = [
    ['color', 'inherit'],
    ['color', 'currentcolor'],
    ['width', 'calc(100% - 2px)'],
    ['background', 'linear-gradient(#fff, #000)'],
    ['transform', 'rotate(45deg)'],
    ['display', 'inherit'],
    ['opacity', 'var(--o)'],
    ['margin', 'var(--m)'],
    ['width', 'unset'],
    ['color', 'initial'],
  ];
  for (const [prop, rawValue] of cases) {
    const result = normalizeDeclaration(prop, rawValue);
    assert.equal(result.kind, 'other', `${prop}: ${rawValue}`);
    assert.equal(result.normalized, null);
    assert.equal(result.raw, rawValue);
  }
});

test('normalizeDeclaration classifies unknown keywords on non-enum properties as other', () => {
  const cases = [
    ['width', 'abc'],
    ['font-size', 'bogus'],
    ['opacity', 'bogus'],
    ['z-index', 'abc'],
    ['height', 'notalength'],
  ];
  for (const [prop, rawValue] of cases) {
    const result = normalizeDeclaration(prop, rawValue);
    assert.equal(result.kind, 'other', `${prop}: ${rawValue}`);
    assert.equal(result.normalized, null);
    assert.equal(result.raw, rawValue);
  }
  assert.equal(normalizeDeclaration('display', 'flex').kind, 'enum');
  assert.equal(normalizeDeclaration('display', 'flex').normalized, 'flex');
  assert.equal(normalizeDeclaration('overflow', 'hidden auto').kind, 'enum');
  assert.equal(normalizeDeclaration('opacity', '0.5').kind, 'unit');
  assert.equal(normalizeDeclaration('width', '10px').kind, 'length');
});

test('normalizeDeclaration rejects unitless nonzero values for length properties', () => {
  const width = normalizeDeclaration('width', '10');
  assert.equal(width.kind, 'other');
  assert.equal(width.normalized, null);
  assert.equal(normalizeDeclaration('height', '12.5').kind, 'other');
  assert.equal(normalizeDeclaration('opacity', '10').kind, 'unit');
  assert.equal(normalizeDeclaration('width', '10px').kind, 'length');
});

test('extractRulesFromPage flattens style/media/supports/layer/nested rules in order', async () => {
  const doc = buildFakeDocument();
  const data = await extractRulesFromPage(fakeEvaluate(doc));
  assert.deepEqual(data.rules.map((rule) => rule.selectorKey), [
    'body',
    '.card, #main .card',
    'a:hover',
    '.grid',
    '.layer',
    '.parent',
    '.parent:hover',
    '.parent .child',
    ':has(.x)',
    'li:nth-child(odd)',
    '[data-x="y" i]',
  ]);
  assert.deepEqual(data.rules.map((rule) => rule.order), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(data.rules[0].media, null);
  assert.deepEqual(data.rules[1].media, { minWidth: 600 });
  assert.deepEqual(data.rules[2].media, { minWidth: 600 });
  for (const index of [3, 4, 5, 6, 7, 9, 10]) {
    assert.equal(data.rules[index].media, null, `rule ${index} media`);
  }
  assert.equal(data.rules[3].supports, '(display: grid)');
  assert.deepEqual(data.stats, {
    ruleCount: 11,
    selectorCount: 12,
    mediaRuleCount: 1,
    skippedSheets: 1,
    parseErrors: 2,
    droppedUnsupportedMedia: 0,
  });
  assert.equal(data.parseErrorDetails.length, 2);
  assert.equal(data.skippedSheetDetails.length, 1);
  assert.equal(data.skippedSheetDetails[0].index, 1);
  assert.equal(data.skippedSheetDetails[0].errorName, 'SecurityError');
});

test('extractRulesFromPage normalizes declarations preserving custom properties and important', async () => {
  const data = await extractRulesFromPage(fakeEvaluate(buildFakeDocument()));
  assert.deepEqual(data.rules[0].declarations, [
    {
      prop: 'color', raw: '#112233', important: false, kind: 'color',
      normalized: { r: 17, g: 34, b: 51, a: 1 },
    },
    {
      prop: '--Accent', raw: 'RED', important: false, kind: 'other', normalized: 'RED',
    },
  ]);
  assert.deepEqual(data.rules[1].declarations[0], {
    prop: 'display', raw: 'FLEX', important: false, kind: 'enum', normalized: 'flex',
  });
  assert.deepEqual(data.rules[1].declarations[1], {
    prop: 'opacity', raw: '0.5', important: false, kind: 'unit', normalized: { value: 0.5, unit: '' },
  });
  assert.deepEqual(data.rules[2].declarations[0], {
    prop: 'color', raw: 'rgb(255, 0, 0)', important: false, kind: 'color',
    normalized: { r: 255, g: 0, b: 0, a: 1 },
  });
  assert.deepEqual(data.rules[2].declarations[1], {
    prop: 'text-decoration', raw: 'none', important: true, kind: 'shorthand', normalized: 'none',
  });
  const calcDecl = data.rules[9].declarations[0];
  assert.equal(calcDecl.prop, 'width');
  assert.equal(calcDecl.raw, 'calc(100% - 4px)');
  assert.equal(calcDecl.important, false);
  assert.equal(calcDecl.kind, 'other');
  assert.equal(calcDecl.normalized, null);
});

test('extractRulesFromPage records selector parse errors and continues', async () => {
  const data = await extractRulesFromPage(fakeEvaluate(buildFakeDocument()));
  assert.equal(data.stats.parseErrors, 2);
  assert.equal(data.parseErrorDetails[0].selectorText, 'a::before');
  assert.equal(data.parseErrorDetails[0].position, 1);
  assert.equal(data.parseErrorDetails[0].orderInPage, 9);
  assert.ok(data.parseErrorDetails[0].message.includes('pseudo-element'));
  assert.equal(data.parseErrorDetails[1].selectorText, ':has(:has(.x))');
  assert.equal(data.parseErrorDetails[1].orderInPage, 10);
  assert.equal(data.rules[9].selectorKey, 'li:nth-child(odd)');
  assert.equal(data.rules[9].order, 9);
});

test('extractRulesFromPage computes selector stats, specificity and selectorKey', async () => {
  const data = await extractRulesFromPage(fakeEvaluate(buildFakeDocument()));
  assert.equal(data.rules[1].selectorAst.type, 'selectorList');
  assert.deepEqual(data.rules[1].specificity, [1, 1, 0]);
  assert.equal(data.rules[1].selectorKey, '.card, #main .card');
  assert.deepEqual(data.rules[2].specificity, [0, 1, 1]);
  assert.equal(data.rules[2].selectorKey, 'a:hover');
  assert.deepEqual(data.rules[10].specificity, [0, 1, 0]);
  assert.deepEqual(data.rules[8].specificity, [0, 1, 0]);
  assert.deepEqual(data.rules[5].specificity, [0, 1, 0]);
  assert.deepEqual(data.rules[6].specificity, [0, 2, 0]);
  assert.deepEqual(data.rules[7].specificity, [0, 2, 0]);
});

test('extractRulesFromPage output is JSON-serializable', async () => {
  const data = await extractRulesFromPage(fakeEvaluate(buildFakeDocument()));
  assert.deepEqual(JSON.parse(JSON.stringify(data)), data);
});

test('extractRulesFromPage handles empty sheets and nested media queries', async () => {
  const empty = await extractRulesFromPage(fakeEvaluate({ styleSheets: [] }));
  assert.deepEqual(empty.rules, []);
  assert.deepEqual(empty.stats, {
    ruleCount: 0, selectorCount: 0, mediaRuleCount: 0, skippedSheets: 0, parseErrors: 0, droppedUnsupportedMedia: 0,
  });
  assert.deepEqual(empty.parseErrorDetails, []);
  const doc = {
    styleSheets: [
      {
        href: 'nested.css',
        cssRules: [
          makeMediaRule('(min-width: 400px)', [
            makeMediaRule('(max-width: 900px)', [
              makeStyleRule('.responsive', [['width', '50%']]),
            ]),
          ]),
        ],
      },
      { href: 'null-rules.css', cssRules: null },
      null,
    ],
  };
  const nested = await extractRulesFromPage(fakeEvaluate(doc));
  assert.equal(nested.rules.length, 1);
  assert.deepEqual(nested.rules[0].media, { minWidth: 400, maxWidth: 900 });
  assert.equal(nested.stats.mediaRuleCount, 2);
  assert.equal(nested.stats.skippedSheets, 0);
  assert.equal(nested.stats.ruleCount, 1);
  assert.deepEqual(nested.rules[0].declarations[0].normalized, { value: 50, unit: '%' });
});

test('extractRulesFromPage intersects nested media queries with inner medium types', async () => {
  const doc = {
    styleSheets: [
      {
        href: 'nested-screen.css',
        cssRules: [
          makeMediaRule('(min-width: 600px)', [
            makeMediaRule('screen and (max-width: 900px)', [
              makeStyleRule('.nested-screen', [['width', '50%']]),
            ]),
          ]),
          makeMediaRule('(max-width: 600px)', [
            makeMediaRule('(max-width: 800px)', [
              makeStyleRule('.nested-max', [['width', '25%']]),
            ]),
          ]),
          makeMediaRule('(min-width: 800px)', [
            makeMediaRule('only screen and (min-width: 600px)', [
              makeStyleRule('.nested-min', [['width', '75%']]),
            ]),
          ]),
        ],
      },
    ],
  };
  const result = await extractRulesFromPage(fakeEvaluate(doc));
  assert.equal(result.rules.length, 3);
  assert.deepEqual(result.rules[0].media, { minWidth: 600, maxWidth: 900 });
  assert.deepEqual(result.rules[1].media, { maxWidth: 600 });
  assert.deepEqual(result.rules[2].media, { minWidth: 800 });
  assert.equal(result.stats.mediaRuleCount, 6);
});

test('extractRulesFromPage rejects invalid evaluateFn and propagates evaluate errors', async () => {
  await assert.rejects(() => extractRulesFromPage(null), TypeError);
  await assert.rejects(() => extractRulesFromPage('nope'), TypeError);
  await assert.rejects(async () => {
    await extractRulesFromPage(async () => {
      throw new Error('page crashed');
    });
  }, /page crashed/);
  await assert.rejects(() => extractRulesFromPage(async () => ({ rules: 'bad' })), /malformed/);
  await assert.rejects(() => extractRulesFromPage(async () => null), /malformed/);
});

test('extractRulesFromPage supports styles without item() method', async () => {
  const style = {
    length: 2,
    0: 'color',
    1: '--x',
    getPropertyValue(prop) {
      return prop === 'color' ? '#000' : '1px';
    },
    getPropertyPriority() {
      return '';
    },
  };
  const doc = {
    styleSheets: [
      { href: 'inline', cssRules: [{ type: 1, selectorText: 'div', style, cssText: 'div{}' }] },
    ],
  };
  const data = await extractRulesFromPage(fakeEvaluate(doc));
  assert.equal(data.rules.length, 1);
  assert.deepEqual(data.rules[0].declarations.map((decl) => decl.prop), ['color', '--x']);
  assert.deepEqual(data.rules[0].declarations[0].normalized, { r: 0, g: 0, b: 0, a: 1 });
  assert.equal(data.rules[0].declarations[1].normalized, '1px');
});

test('extractRulesFromPage handles a sheet entry without cssRules property', async () => {
  const doc = {
    styleSheets: [
      { href: 'empty.css' },
      makeSheet([makeStyleRule('div', [['color', 'red']])]),
    ],
  };
  const data = await extractRulesFromPage(fakeEvaluate(doc));
  assert.equal(data.rules.length, 1);
  assert.equal(data.rules[0].selectorKey, 'div');
  assert.equal(data.stats.skippedSheets, 0);
});

test('extractFontFaceRules collects font-face metadata and skips cross-origin sheets', async () => {
  const fontFace1 = {
    type: 5,
    cssText: '@font-face { font-family: "Inter"; src: url(inter.woff2); }',
    style: makeStyle([
      ['font-family', '"Inter"'],
      ['src', 'url(inter.woff2)  format("woff2")'],
      ['font-weight', '700'],
      ['font-style', 'italic'],
      ['font-display', 'swap'],
      ['unicode-range', 'U+0000-00FF'],
    ]),
  };
  const fontFace2 = {
    type: 5,
    cssText: '@font-face { font-family: Mono; }',
    style: makeStyle([
      ['font-family', "'Mono'"],
      ['src', 'url(mono.woff2)'],
      ['font-weight', '400'],
    ]),
  };
  const fontFaceByCssText = {
    type: 0,
    cssText: '@font-face { font-family: "Web"; }',
    style: makeStyle([['font-family', 'Web'], ['src', 'url(web.woff2)']]),
  };
  const pageRule = { type: 6, style: makeStyle([['margin', '1in']]) };
  const nonFontNoSelector = { type: 0, cssText: 'div {}', style: makeStyle([['color', 'red']]) };
  const doc = {
    styleSheets: [
      makeSheet([
        fontFace1,
        makeMediaRule('screen and (min-width: 600px)', [
          fontFace2,
          makeStyleRule('.x', [['color', 'red']]),
        ]),
        pageRule,
        nonFontNoSelector,
      ]),
      makeCrossOriginSheet(),
      makeSheet([fontFaceByCssText], 'second.css'),
    ],
  };
  const data = await extractFontFaceRules(fakeEvaluate(doc));
  assert.deepEqual(data.stats, { fontFaceCount: 3, skippedSheets: 1 });
  assert.deepEqual(data.fontFaces.map((face) => face.family), ['Inter', 'Mono', 'Web']);
  assert.equal(data.fontFaces[0].src, 'url(inter.woff2) format("woff2")');
  assert.equal(data.fontFaces[0].weight, '700');
  assert.equal(data.fontFaces[0].style, 'italic');
  assert.equal(data.fontFaces[0].display, 'swap');
  assert.equal(data.fontFaces[0].unicodeRange, 'U+0000-00FF');
  assert.equal(data.fontFaces[0].declarations.length, 6);
  assert.equal(data.fontFaces[1].weight, '400');
  assert.equal(data.fontFaces[2].src, 'url(web.woff2)');
  assert.deepEqual(JSON.parse(JSON.stringify(data)), data);
});

test('extractFontFaceRules validates evaluateFn and malformed collector output', async () => {
  await assert.rejects(() => extractFontFaceRules(null), TypeError);
  await assert.rejects(() => extractFontFaceRules(async () => ({})), /malformed/);
  const empty = await extractFontFaceRules(fakeEvaluate({ styleSheets: [] }));
  assert.deepEqual(empty, { fontFaces: [], stats: { fontFaceCount: 0, skippedSheets: 0 } });
});

test('extractRulesFromPage only touches styleSheets via injected collector', async () => {
  const calls = [];
  const doc = { styleSheets: [makeSheet([makeStyleRule('p', [['color', 'red']])])] };
  const evaluateFn = async (fn, arg) => {
    calls.push({ fnType: typeof fn, arg });
    return fn(Object.assign({}, arg || {}, { documentOverride: doc }));
  };
  const data = await extractRulesFromPage(evaluateFn, { tag: 'test' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fnType, 'function');
  assert.deepEqual(calls[0].arg, {});
  assert.equal(data.rules.length, 1);
  assert.equal(data.rules[0].selectorKey, 'p');
});

test('air-compiler sources obey hygiene constraints', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sourceDir = path.resolve(here, '../../tools/air-compiler');
  const sources = new Map([
    ['selector-compile.mjs', fs.readFileSync(path.join(sourceDir, 'selector-compile.mjs'), 'utf8')],
    ['css-extract.mjs', fs.readFileSync(path.join(sourceDir, 'css-extract.mjs'), 'utf8')],
  ]);
  const testSource = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  const forbiddenCall = ['ev', 'al('].join('');
  const forbiddenCtor = ['new', ' ', 'Function', '('].join('');
  const driveLetter = /[A-Za-z]:[\\/]/;
  for (const [name, src] of sources) {
    assert.ok(!/\bfrom\s+['"]node:/.test(src), `${name} must not import node: modules`);
    assert.ok(!/\bimport\s*\(\s*['"]node:/.test(src), `${name} must not dynamically import node: modules`);
    assert.ok(!/playwright/i.test(src), `${name} must not reference playwright`);
    assert.ok(!/pngjs/i.test(src), `${name} must not reference pngjs`);
    assert.ok(!src.includes(forbiddenCall), `${name} must not contain ${forbiddenCall}`);
    assert.ok(!src.includes(forbiddenCtor), `${name} must not contain ${forbiddenCtor}`);
    assert.ok(!driveLetter.test(src), `${name} must not contain hardcoded drive letters`);
    assert.ok(!src.includes('\r'), `${name} must use LF line endings`);
    assert.ok(!/\b(?:window|HTMLElement|getComputedStyle|elementFromPoint|MutationObserver|customElements)\b/.test(src), `${name} must avoid DOM globals`);
    assert.ok(!/\bdocument\s*[.[]/.test(src), `${name} must access document only through globalThis bracket key`);
  }
  assert.ok(!testSource.includes('\r'), 'test file must use LF line endings');
  assert.ok(!testSource.includes(forbiddenCall), 'test file must not contain forbidden call literal');
  assert.ok(!testSource.includes(forbiddenCtor), 'test file must not contain forbidden ctor literal');
});
