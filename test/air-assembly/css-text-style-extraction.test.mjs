import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCssDeclarations, parseCssTextToRules, stripCssComments } from '../../src/air-assembly/css-text.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

function declMap(declarations) {
  const map = new Map();
  for (const decl of declarations) map.set(decl.prop, decl.value);
  return map;
}

test('m1370 text style fields extract verbatim from a realistic stylesheet rule', () => {
  const css = `
.card .tagline {
  font-size: 20px;
  font-weight: 700;
  letter-spacing: 0.42em;
  line-height: 1.5;
  text-shadow: 0 2px 4px rgba(0, 0, 0, 0.5), 0 0 1px #000;
  color: #fff;
}`;
  const parsed = parseCssTextToRules(css);
  assert.equal(parsed.rules.length, 1);
  assert.equal(parsed.rules[0].selector, '.card .tagline');
  assert.equal(parsed.rules[0].media, null);
  assert.equal(parsed.rules[0].order, 0);
  assert.deepEqual(parsed.rules[0].declarations, [
    { prop: 'font-size', value: '20px', important: false },
    { prop: 'font-weight', value: '700', important: false },
    { prop: 'letter-spacing', value: '0.42em', important: false },
    { prop: 'line-height', value: '1.5', important: false },
    { prop: 'text-shadow', value: '0 2px 4px rgba(0, 0, 0, 0.5), 0 0 1px #000', important: false },
    { prop: 'color', value: '#fff', important: false },
  ]);
});

test('m1370 font-size px and unit strings stay exact strings with no 16px fallback', () => {
  const css = `.sizes {
  font-size: 20px;
  --rem: 1.25rem;
  --em: 0.875em;
  --pct: 150%;
  --pt: 14pt;
  --calc: clamp(12px, 2vw, 20px);
}`;
  const [rule] = parseCssTextToRules(css).rules;
  assert.deepEqual(rule.declarations, [
    { prop: 'font-size', value: '20px', important: false },
    { prop: '--rem', value: '1.25rem', important: false },
    { prop: '--em', value: '0.875em', important: false },
    { prop: '--pct', value: '150%', important: false },
    { prop: '--pt', value: '14pt', important: false },
    { prop: '--calc', value: 'clamp(12px, 2vw, 20px)', important: false },
  ]);
  for (const decl of rule.declarations) assert.equal(typeof decl.value, 'string');

  // Missing font-size is not replaced with a 16px (or any) default.
  const plain = declMap(parseCssDeclarations('color: red; display: block'));
  assert.equal(plain.has('font-size'), false);
  assert.equal(plain.get('color'), 'red');
});

test('m1370 font-weight keywords and numeric strings are preserved without coercion', () => {
  const declarations = parseCssDeclarations(
    'font-weight: bold; --w2: normal; --w3: bolder; --w4: lighter; --w5: 100; --w6: 600; --w7: 700',
  );
  assert.deepEqual(declarations, [
    { prop: 'font-weight', value: 'bold', important: false },
    { prop: '--w2', value: 'normal', important: false },
    { prop: '--w3', value: 'bolder', important: false },
    { prop: '--w4', value: 'lighter', important: false },
    { prop: '--w5', value: '100', important: false },
    { prop: '--w6', value: '600', important: false },
    { prop: '--w7', value: '700', important: false },
  ]);
  for (const decl of declarations) assert.equal(typeof decl.value, 'string');
  assert.notEqual(declMap(declarations).get('--w6'), 600);
});

test('m1370 letter-spacing keeps explicit zero, negative and unit strings', () => {
  const declarations = parseCssDeclarations(
    'letter-spacing: 0; --zero-px: 0px; --neg: -0.5px; --em: 0.42em; --normal: normal; --calc: calc(0.05em + 1px)',
  );
  const map = declMap(declarations);
  assert.equal(declarations.length, 6);
  assert.equal(map.get('letter-spacing'), '0');
  assert.equal(map.get('--zero-px'), '0px');
  assert.equal(map.get('--neg'), '-0.5px');
  assert.equal(map.get('--em'), '0.42em');
  assert.equal(map.get('--normal'), 'normal');
  assert.equal(map.get('--calc'), 'calc(0.05em + 1px)');

  // `0` in the last position is still a real declaration, not falsy-dropped.
  const trailingZero = parseCssDeclarations('color: red; letter-spacing: 0');
  assert.deepEqual(trailingZero[1], { prop: 'letter-spacing', value: '0', important: false });
});

test('m1370 line-height unitless multiplier versus px and percent is never confused', () => {
  const declarations = parseCssDeclarations(
    'line-height: 1.5; line-height: 24px; line-height: 150%; line-height: 0',
  );
  assert.deepEqual(declarations, [
    { prop: 'line-height', value: '1.5', important: false },
    { prop: 'line-height', value: '24px', important: false },
    { prop: 'line-height', value: '150%', important: false },
    { prop: 'line-height', value: '0', important: false },
  ]);

  // The `font` shorthand stays one declaration; css-text does not rewrite its size/line-height.
  const shorthand = parseCssDeclarations('font: italic 600 20px/1.5 "Inter", sans-serif; letter-spacing: 0');
  assert.deepEqual(shorthand, [
    { prop: 'font', value: 'italic 600 20px/1.5 "Inter", sans-serif', important: false },
    { prop: 'letter-spacing', value: '0', important: false },
  ]);
});

test('m1370 text-shadow preserves comma layers, rgba commas and zero blur in source order', () => {
  const declarations = parseCssDeclarations(
    'text-shadow: 0 1px 0 rgba(0,0,0,0.75), -1px 0 0 #fff, 0 0 0 transparent; text-shadow: none',
  );
  assert.equal(declarations.length, 2);
  assert.equal(declarations[0].prop, 'text-shadow');
  assert.equal(declarations[0].value, '0 1px 0 rgba(0,0,0,0.75), -1px 0 0 #fff, 0 0 0 transparent');
  assert.deepEqual(declarations[0].value.split(', '), [
    '0 1px 0 rgba(0,0,0,0.75)',
    '-1px 0 0 #fff',
    '0 0 0 transparent',
  ]);
  // Explicit zero blur in the last layer is retained verbatim.
  assert.ok(declarations[0].value.endsWith('0 0 0 transparent'));
  assert.deepEqual(declarations[1], { prop: 'text-shadow', value: 'none', important: false });
});

test('m1370 multi-line style values keep their content and extract !important', () => {
  const css = `.title {
  text-shadow:
    0 1px 2px rgba(0, 0, 0, 0.6),
    0 0 1px #000 !important;
  line-height:
    1.5 !important;
}`;
  const [rule] = parseCssTextToRules(css).rules;
  assert.deepEqual(rule.declarations, [
    {
      prop: 'text-shadow',
      value: '0 1px 2px rgba(0, 0, 0, 0.6),\n    0 0 1px #000',
      important: true,
    },
    { prop: 'line-height', value: '1.5', important: true },
  ]);
  assert.equal(rule.declarations.some((d) => d.value.includes('!important')), false);

  assert.deepEqual(parseCssDeclarations('font-family: "Segoe UI",\n  sans-serif !important'), [
    { prop: 'font-family', value: '"Segoe UI",\n  sans-serif', important: true },
  ]);
});

test('m1370 single-line !important variants and quoted literals are classified correctly', () => {
  const declarations = parseCssDeclarations(
    'font-weight: 700!important; letter-spacing: 0px ! IMPORTANT; line-height: 1.5 !important; content: "!important"; font-family: "Foo!important"; --label: "a" !important',
  );
  assert.deepEqual(declarations, [
    { prop: 'font-weight', value: '700', important: true },
    { prop: 'letter-spacing', value: '0px', important: true },
    { prop: 'line-height', value: '1.5', important: true },
    { prop: 'content', value: '"!important"', important: false },
    { prop: 'font-family', value: '"Foo!important"', important: false },
    { prop: '--label', value: '"a"', important: true },
  ]);
});

test('m1370 explicit zero values combined with !important keep both the zero and the flag', () => {
  const declarations = parseCssDeclarations(
    'letter-spacing: 0 !important; text-shadow: 0 0 0 rgba(0,0,0,0) !important; line-height: 0px !important; font-weight: 400 !important',
  );
  assert.deepEqual(declarations, [
    { prop: 'letter-spacing', value: '0', important: true },
    { prop: 'text-shadow', value: '0 0 0 rgba(0,0,0,0)', important: true },
    { prop: 'line-height', value: '0px', important: true },
    { prop: 'font-weight', value: '400', important: true },
  ]);
});

test('m1370 missing/empty values and non-string input fall back by omission, never fabricated defaults', () => {
  assert.deepEqual(parseCssDeclarations(''), []);
  assert.deepEqual(parseCssDeclarations('   ;  ; '), []);
  assert.deepEqual(parseCssDeclarations(null), []);
  assert.deepEqual(parseCssDeclarations(undefined), []);
  assert.deepEqual(parseCssDeclarations('/* only a comment */'), []);
  assert.deepEqual(parseCssDeclarations('font-size: ; font-weight: !important; color: red'), [
    { prop: 'color', value: 'red', important: false },
  ]);
  assert.deepEqual(parseCssDeclarations(': red'), []);
  assert.deepEqual(parseCssDeclarations('font-size'), []);
});

test('m1370 comments inside declaration lists are stripped like stylesheet rule blocks', () => {
  assert.deepEqual(
    parseCssDeclarations('font-size: 20px; /* note */ letter-spacing: 0px; /* x */ font-weight:bold'),
    [
      { prop: 'font-size', value: '20px', important: false },
      { prop: 'letter-spacing', value: '0px', important: false },
      { prop: 'font-weight', value: 'bold', important: false },
    ],
  );
  assert.deepEqual(parseCssDeclarations('color/*c*/: red'), [
    { prop: 'color', value: 'red', important: false },
  ]);
  assert.deepEqual(parseCssDeclarations('color: red/*c*/!important'), [
    { prop: 'color', value: 'red', important: true },
  ]);
  // Comment glue between tokens becomes one space, matching parseCssTextToRules.
  assert.deepEqual(parseCssDeclarations('margin: 0/*c*/0'), [
    { prop: 'margin', value: '0 0', important: false },
  ]);
});

test('m1370 inline declaration parse and stylesheet rule parse agree on commented style blocks', () => {
  const block = 'font-size: 20px; /* note */ letter-spacing: 0px; text-shadow: 0 0 0 /*c*/ rgba(0, 0, 0, 0.5)';
  const direct = parseCssDeclarations(block);
  const viaRule = parseCssTextToRules(`.x { ${block} }`).rules[0].declarations;
  assert.deepEqual(direct, viaRule);
  assert.deepEqual(declMap(direct), new Map([
    ['font-size', '20px'],
    ['letter-spacing', '0px'],
    ['text-shadow', '0 0 0  rgba(0, 0, 0, 0.5)'],
  ]));
});

test('m1370 comment markers inside quoted text and url() values survive declaration parsing', () => {
  assert.deepEqual(parseCssDeclarations('content: "/*keep*/"; font-size: 20px'), [
    { prop: 'content', value: '"/*keep*/"', important: false },
    { prop: 'font-size', value: '20px', important: false },
  ]);
  assert.deepEqual(
    parseCssDeclarations('background: url(data:image/svg+xml,<svg>/*x*/</svg>); letter-spacing: 0'),
    [
      { prop: 'background', value: 'url(data:image/svg+xml,<svg>/*x*/</svg>)', important: false },
      { prop: 'letter-spacing', value: '0', important: false },
    ],
  );
  assert.equal(stripCssComments('text-shadow:0/*c*/2px'), 'text-shadow:0 2px');
  assert.equal(stripCssComments('font-family: "A/*B*/C"'), 'font-family: "A/*B*/C"');
});

test('m1370 escaped delimiters and data-uri semicolons do not split text style declarations', () => {
  const backslash = String.fromCharCode(92);
  assert.deepEqual(parseCssDeclarations(`content: a${backslash};b; letter-spacing: 0`), [
    { prop: 'content', value: `a${backslash};b`, important: false },
    { prop: 'letter-spacing', value: '0', important: false },
  ]);
  assert.deepEqual(parseCssDeclarations('content: "a;b:c"; font-size: 20px'), [
    { prop: 'content', value: '"a;b:c"', important: false },
    { prop: 'font-size', value: '20px', important: false },
  ]);
  assert.deepEqual(parseCssDeclarations('background: url(data:image/svg+xml;utf8,<svg></svg>); letter-spacing: 0'), [
    { prop: 'background', value: 'url(data:image/svg+xml;utf8,<svg></svg>)', important: false },
    { prop: 'letter-spacing', value: '0', important: false },
  ]);
});

test('m1370 property names and values are trimmed without rewriting case or inner whitespace', () => {
  const declarations = parseCssDeclarations('  FONT-SIZE :  20px ;\n\tletter-spacing:\t0.05em  ');
  assert.deepEqual(declarations, [
    { prop: 'FONT-SIZE', value: '20px', important: false },
    { prop: 'letter-spacing', value: '0.05em', important: false },
  ]);
  const parsed = parseCssTextToRules('.a\n  .b { font-size: 20px }');
  assert.equal(parsed.rules[0].selector, '.a .b');
  assert.deepEqual(parsed.rules[0].declarations, [
    { prop: 'font-size', value: '20px', important: false },
  ]);
});

test('m1370 @media style rules carry media text and nested queries combine', () => {
  const parsed = parseCssTextToRules(
    '@media (min-width: 600px) { .tagline { font-size: 24px; letter-spacing: 0.1em } } @media screen, print { @media (min-width: 500px) { .sub { line-height: 1.25 } } }',
  );
  assert.equal(parsed.rules.length, 2);
  assert.equal(parsed.rules[0].selector, '.tagline');
  assert.equal(parsed.rules[0].media, '(min-width: 600px)');
  assert.deepEqual(parsed.rules[0].declarations, [
    { prop: 'font-size', value: '24px', important: false },
    { prop: 'letter-spacing', value: '0.1em', important: false },
  ]);
  assert.equal(parsed.rules[1].media, 'screen and (min-width: 500px), print and (min-width: 500px)');
  assert.deepEqual(parsed.rules[1].declarations, [
    { prop: 'line-height', value: '1.25', important: false },
  ]);
});

test('m1370 compileCssTextsToRules keeps text style order across sources and drops only invalid selectors', () => {
  const compiled = compileCssTextsToRules([
    '.tagline { font-size: 20px; letter-spacing: 0 }',
    '@media screen { .subtitle { font-size: 14px; text-shadow: 0 0 0 #000 } }',
    '.bad..syntax, .good { font-weight: 600; line-height: 1.2 }',
  ]);
  assert.deepEqual(compiled.rules.map((r) => r.selector), ['.tagline', '.subtitle', '.good']);
  assert.deepEqual(compiled.rules.map((r) => r.media), [null, 'screen', null]);
  assert.deepEqual(compiled.rules.map((r) => r.order), [0, 1, 2]);
  assert.deepEqual(compiled.rules[0].declarations, [
    { prop: 'font-size', value: '20px', important: false },
    { prop: 'letter-spacing', value: '0', important: false },
  ]);
  assert.deepEqual(compiled.rules[1].declarations, [
    { prop: 'font-size', value: '14px', important: false },
    { prop: 'text-shadow', value: '0 0 0 #000', important: false },
  ]);
  assert.deepEqual(compiled.rules[2].declarations, [
    { prop: 'font-weight', value: '600', important: false },
    { prop: 'line-height', value: '1.2', important: false },
  ]);
  assert.equal(compiled.stats.ruleCount, 3);
  assert.equal(compiled.stats.sourceCount, 3);
  assert.equal(compiled.stats.skippedSelectors.length, 1);
  assert.equal(compiled.stats.skippedSelectors[0].selector, '.bad..syntax');
});
