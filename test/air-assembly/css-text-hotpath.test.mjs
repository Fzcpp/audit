import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCssTextToRules,
  parseCssDeclarations,
  splitTopLevelCss,
  stripCssComments,
  combineMediaQueries,
  parseCssImport,
} from '../../src/air-assembly/css-text.mjs';

const SAMPLE_CSS = [
  '.a1_b-c, .z9 { color: red; --x_y-1: 10px !important; }',
  '.h\\:x { display: none }',
  '@media screen and (min-width: 10px) { .m { margin: 0 1px } }',
].join(' ');

test('parseCssTextToRules: ident-heavy selectors and declarations parse like the reference behavior', () => {
  const result = parseCssTextToRules(SAMPLE_CSS);
  assert.equal(result.rules.length, 3);
  assert.equal(result.rules[0].selector, '.a1_b-c, .z9');
  assert.deepEqual(result.rules[0].declarations, [
    { prop: 'color', value: 'red', important: false },
    { prop: '--x_y-1', value: '10px', important: true },
  ]);
  assert.equal(result.rules[0].media, null);
  assert.equal(result.rules[0].order, 0);

  assert.equal(result.rules[1].selector, '.h\\:x');
  assert.deepEqual(result.rules[1].declarations, [{ prop: 'display', value: 'none', important: false }]);
  assert.equal(result.rules[1].media, null);
  assert.equal(result.rules[1].order, 1);

  assert.equal(result.rules[2].selector, '.m');
  assert.deepEqual(result.rules[2].declarations, [{ prop: 'margin', value: '0 1px', important: false }]);
  assert.equal(result.rules[2].media, 'screen and (min-width: 10px)');
  assert.equal(result.rules[2].order, 2);

  assert.equal(result.skippedRules, 0);
  assert.deepEqual(result.parseErrors, []);
  assert.equal(result.nextOrder, 3);
  assert.deepEqual(result.keyframes, []);
  assert.deepEqual(result.imports, []);
});

test('parseCssDeclarations: ident, digit, underscore, hyphen and custom-property names keep exact shape', () => {
  assert.deepEqual(parseCssDeclarations('color: red; --custom_1: 10px !important; _u: 1px'), [
    { prop: 'color', value: 'red', important: false },
    { prop: '--custom_1', value: '10px', important: true },
    { prop: '_u', value: '1px', important: false },
  ]);
});

test('splitTopLevelCss: plain, escaped-char and hex-escape boundaries', () => {
  assert.deepEqual(splitTopLevelCss('a,b,c', ','), ['a', 'b', 'c']);
  assert.deepEqual(splitTopLevelCss('a\\,b,c', ','), ['a\\,b', 'c']);
  assert.deepEqual(splitTopLevelCss('a\\\\,b', ','), ['a\\\\', 'b']);
  assert.deepEqual(splitTopLevelCss('a\\2c b,c', ','), ['a\\2c b', 'c']);
  assert.deepEqual(splitTopLevelCss('a\\41,b', ','), ['a\\41', 'b']);
  assert.deepEqual(splitTopLevelCss('a\\000041 ,b', ','), ['a\\000041 ', 'b']);
  assert.deepEqual(splitTopLevelCss('a\\000041 b,c', ','), ['a\\000041 b', 'c']);
  assert.deepEqual(splitTopLevelCss('a\\0000411,b', ','), ['a\\0000411', 'b']);
});

test('stripCssComments: ident glue, delimiter boundary, strings and escaped quotes', () => {
  assert.equal(stripCssComments('a/*x*/b'), 'a b');
  assert.equal(stripCssComments('a/*x*/,b'), 'a,b');
  assert.equal(stripCssComments('content: "a/*x*/b"'), 'content: "a/*x*/b"');
  assert.equal(stripCssComments('content: "a\\"/*x*/b"'), 'content: "a\\"/*x*/b"');
});

test('combineMediaQueries and parseCssImport keep media/import handling', () => {
  assert.equal(
    combineMediaQueries('screen', 'print, (min-width: 1px)'),
    'screen and print, screen and (min-width: 1px)',
  );
  const imp = parseCssImport(' "a.css" screen and (x: 1)');
  assert.equal(imp.href, 'a.css');
  assert.equal(imp.media, 'screen and (x: 1)');
});

test('repeat calls stay equivalent and returned graphs are fresh per call', () => {
  const first = parseCssTextToRules(SAMPLE_CSS);
  const second = parseCssTextToRules(SAMPLE_CSS);
  assert.deepEqual(second, first);
  assert.notStrictEqual(second, first);
  assert.notStrictEqual(second.rules, first.rules);
  assert.notStrictEqual(second.rules[0], first.rules[0]);
  assert.notStrictEqual(second.rules[0].declarations, first.rules[0].declarations);
  assert.notStrictEqual(second.rules[0].declarations[0], first.rules[0].declarations[0]);
});

test('mutating a returned result does not contaminate later calls', () => {
  const baseline = parseCssTextToRules(SAMPLE_CSS);
  const mutated = parseCssTextToRules(SAMPLE_CSS);
  mutated.rules.push({ selector: 'poison', declarations: [], media: null, order: 999 });
  mutated.rules[0].selector = 'poison';
  mutated.rules[0].declarations.push({ prop: 'poison', value: '1', important: false });
  mutated.rules[0].declarations[0].value = 'poison';
  mutated.imports.push({ href: 'poison.css', media: null, order: 0 });
  mutated.parseErrors.push('poison');

  const after = parseCssTextToRules(SAMPLE_CSS);
  assert.deepEqual(after, baseline);
  assert.equal(after.rules.length, 3);
  assert.equal(after.rules[0].selector, '.a1_b-c, .z9');
  assert.equal(after.rules[0].declarations[0].value, 'red');
});

test('repeated parse-then-mutate loop leaves subsequent results intact', () => {
  const baseline = parseCssTextToRules(SAMPLE_CSS);
  for (let i = 0; i < 200; i += 1) {
    const out = parseCssTextToRules(SAMPLE_CSS);
    out.rules[0].selector = `poison-${i}`;
    out.rules[0].declarations[0].value = `poison-${i}`;
    out.rules.length = 0;
  }
  assert.deepEqual(parseCssTextToRules(SAMPLE_CSS), baseline);

  const parts = splitTopLevelCss('a\\,b,c', ',');
  assert.deepEqual(parts, ['a\\,b', 'c']);
  parts.push('poison');
  parts[0] = 'poison';
  assert.deepEqual(splitTopLevelCss('a\\,b,c', ','), ['a\\,b', 'c']);

  const decls = parseCssDeclarations('color: red; --custom_1: 10px !important');
  assert.equal(decls.length, 2);
  decls[0].value = 'poison';
  decls.length = 0;
  assert.deepEqual(parseCssDeclarations('color: red; --custom_1: 10px !important'), [
    { prop: 'color', value: 'red', important: false },
    { prop: '--custom_1', value: '10px', important: true },
  ]);
});
