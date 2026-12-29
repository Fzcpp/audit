import test from 'node:test';
import assert from 'node:assert/strict';

import { stripCssComments, parseCssDeclarations, splitTopLevelCss, parseCssTextToRules, parseCssImport } from '../../src/air-assembly/css-text.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

test('m1047 stripCssComments: comment between name/number chars becomes one space (no token gluing)', () => {
  assert.equal(stripCssComments('margin: 0/*c*/0;'), 'margin: 0 0;');
  assert.equal(stripCssComments('color: red/**/blue;'), 'color: red blue;');
  assert.equal(stripCssComments('.a { width: 1/*x*/2px; }'), '.a { width: 1 2px; }');
});

test('m1047 stripCssComments: non-gluing neighbours keep the comment dropped (no stray spaces)', () => {
  assert.equal(stripCssComments('/* lead */ .a { color: red; }'), ' .a { color: red; }');
  assert.equal(stripCssComments('.a { color/*c*/: red; }'), '.a { color: red; }');
  assert.equal(stripCssComments('@media (width/*c*/>=100px) { a { b: c; } }'), '@media (width>=100px) { a { b: c; } }');
  assert.equal(stripCssComments('.a /*c*/ .b { color: red; }'), '.a  .b { color: red; }');
});

test('m1047 stripCssComments: comment markers inside quoted strings survive verbatim', () => {
  assert.equal(stripCssComments('.a{content: "/* not a comment */"}'), '.a{content: "/* not a comment */"}');
  assert.equal(
    stripCssComments(".a{content: '/* still a string */'; color: red}"),
    ".a{content: '/* still a string */'; color: red}",
  );
  // escaped quote must not end the string early
  assert.equal(stripCssComments('.a{content: "a\\"/*kept*/b"}'), '.a{content: "a\\"/*kept*/b"}');
  // hex escape swallows following digits so the escaped quote never closes the string
  assert.equal(stripCssComments('.a{content: "\\22/*kept*/b"} .b{color:blue}'), '.a{content: "\\22/*kept*/b"} .b{color:blue}');
});

test('m1047 stripCssComments: unclosed comment eats the rest, unclosed string keeps the rest', () => {
  assert.equal(stripCssComments('.a{color:red} /* never closed .b{color:blue}'), '.a{color:red} ');
  assert.equal(stripCssComments('.a{content: "never closed } .b{color:blue}'), '.a{content: "never closed } .b{color:blue}');
  assert.equal(stripCssComments(''), '');
  assert.equal(stripCssComments(null), '');
});

test('m1047 stripCssComments: comment-like text inside bare url(...) data URIs is literal', () => {
  assert.equal(
    stripCssComments('.a{background:url(data:image/svg+xml,<svg>/*x*/</svg>)} .b{color:blue}'),
    '.a{background:url(data:image/svg+xml,<svg>/*x*/</svg>)} .b{color:blue}',
  );
  // base64-ish payload that happens to contain a slash-star sequence
  assert.equal(
    stripCssComments('.a{background:url(data:image/png;base64,iVBORw0KG*/9)}'),
    '.a{background:url(data:image/png;base64,iVBORw0KG*/9)}',
  );
  // quoted url() keeps the string rule (quotes already protect it)
  assert.equal(stripCssComments('.a{background:url("data:x,/*k*/ y")}'), '.a{background:url("data:x,/*k*/ y")}');
  // an identifier merely ending in "url" does not open a bare-url token
  assert.equal(stripCssComments('.a{--myurl/*c*/: url(x/*k*/y)}'), '.a{--myurl: url(x/*k*/y)}');
});

test('m1047 stripCssComments: comments do not nest (first close wins)', () => {
  assert.equal(stripCssComments('/* a /* b */ .x{color:red}'), ' .x{color:red}');
});

test('m1047 brace matching is string/escape aware: rules after content:"}" survive', () => {
  const parsed = parseCssTextToRules('a{content:"}"}b{color:red}');
  assert.deepEqual(parsed.rules.map((r) => r.selector), ['a', 'b']);
  assert.deepEqual(parsed.rules[0].declarations, [{ prop: 'content', value: '"}"', important: false }]);
  assert.deepEqual(parsed.rules[1].declarations, [{ prop: 'color', value: 'red', important: false }]);

  const escaped = parseCssTextToRules(String.raw`a{content:"\}"}b{color:red}`);
  assert.deepEqual(escaped.rules.map((r) => r.selector), ['a', 'b']);

  const openBrace = parseCssTextToRules('a{content:"{"}b{color:blue}');
  assert.deepEqual(openBrace.rules.map((r) => r.selector), ['a', 'b']);
});

test('m1047 declarations split on top-level semicolons only', () => {
  assert.deepEqual(parseCssDeclarations('content:";"; color:red'), [
    { prop: 'content', value: '";"', important: false },
    { prop: 'color', value: 'red', important: false },
  ]);
  assert.deepEqual(parseCssDeclarations('background:url(data:x;y); width:1px'), [
    { prop: 'background', value: 'url(data:x;y)', important: false },
    { prop: 'width', value: '1px', important: false },
  ]);
});

test('m1047 glued values stay separate through the full parse', () => {
  const parsed = parseCssTextToRules('.a{margin:0/*c*/0; color:red/**/blue}');
  assert.deepEqual(parsed.rules[0].declarations, [
    { prop: 'margin', value: '0 0', important: false },
    { prop: 'color', value: 'red blue', important: false },
  ]);
  const media = parseCssTextToRules('@media (width/*c*/>=100px){a{color:red}}');
  assert.equal(media.rules[0].media, '(width>=100px)');
});

test('m1047 parseCssImport handles the string and url() forms plus media tails', () => {
  assert.deepEqual(parseCssImport('"theme.css"'), { href: 'theme.css', media: null });
  assert.deepEqual(parseCssImport("'theme.css' screen"), { href: 'theme.css', media: 'screen' });
  assert.deepEqual(parseCssImport('url("theme.css") screen and (max-width: 900px)'), {
    href: 'theme.css',
    media: 'screen and (max-width: 900px)',
  });
  assert.deepEqual(parseCssImport('url(theme.css)'), { href: 'theme.css', media: null });
  assert.deepEqual(parseCssImport("url('theme.css') print"), { href: 'theme.css', media: 'print' });
  assert.deepEqual(parseCssImport('url( theme.css ) screen, print'), { href: 'theme.css', media: 'screen, print' });
  assert.equal(parseCssImport('theme.css'), null);
  assert.equal(parseCssImport('"a.css" "b.css"'), null);
  assert.equal(parseCssImport(''), null);
});

test('m1047 @import rules are collected in source order with media text, producing no rules', () => {
  const parsed = parseCssTextToRules('@import url("theme.css") screen and (max-width: 900px); .a{color:red}');
  assert.deepEqual(parsed.imports, [{ href: 'theme.css', media: 'screen and (max-width: 900px)', order: 0 }]);
  assert.deepEqual(parsed.rules.map((r) => r.selector), ['.a']);
  assert.equal(parsed.skippedRules, 0);

  const stringForm = parseCssTextToRules('@import "theme.css"; .a{color:red}');
  assert.deepEqual(stringForm.imports, [{ href: 'theme.css', media: null, order: 0 }]);

  const multi = parseCssTextToRules('@import "a.css"; @import url(b.css); .x{color:green} @import "c.css";');
  assert.deepEqual(multi.imports.map((i) => i.href), ['a.css', 'b.css', 'c.css']);
  assert.deepEqual(multi.rules.map((r) => r.selector), ['.x']);
});

test('m1047 @import tolerates comments between tokens and keeps url data intact', () => {
  const parsed = parseCssTextToRules('@import/*c*/"a.css" screen; .x{y:z}');
  assert.deepEqual(parsed.imports, [{ href: 'a.css', media: 'screen', order: 0 }]);

  const layer = parseCssTextToRules('@import "a.css" layer base; .x{y:z}');
  assert.deepEqual(layer.imports, [{ href: 'a.css', media: null, order: 0 }]);

  const supports = parseCssTextToRules('@import "a.css" supports(display: grid); .x{y:z}');
  assert.deepEqual(supports.imports, [{ href: 'a.css', media: null, order: 0 }]);

  const data = parseCssTextToRules('.a{background:url(data:image/svg+xml,<svg>/*x*/</svg>)}');
  assert.deepEqual(data.rules[0].declarations, [
    { prop: 'background', value: 'url(data:image/svg+xml,<svg>/*x*/</svg>)', important: false },
  ]);
});

test('m1047 malformed and nested @import are skipped and counted, @charset is benign', () => {
  const malformed = parseCssTextToRules('@import "a.css" "b.css"; .x{y:z}');
  assert.deepEqual(malformed.imports, []);
  assert.equal(malformed.skippedRules, 1);
  assert.ok(malformed.parseErrors.some((e) => e.includes('malformed @import')));

  const empty = parseCssTextToRules('@import; .x{y:z}');
  assert.deepEqual(empty.imports, []);
  assert.equal(empty.skippedRules, 1);

  const nested = parseCssTextToRules('@media screen { @import "a.css"; .x{y:z} }');
  assert.deepEqual(nested.imports, []);
  assert.equal(nested.skippedRules, 1);
  assert.deepEqual(nested.rules.map((r) => r.selector), ['.x']);

  const charset = parseCssTextToRules('@charset "UTF-8"; .a{color:red}');
  assert.equal(charset.skippedRules, 0);
  assert.deepEqual(charset.rules.map((r) => r.selector), ['.a']);
});

test('m1047 compileCssTextsToRules surfaces imports additively without breaking existing fields', () => {
  const compiled = compileCssTextsToRules(['@import "a.css" screen; .x{y:z}', '@import url("b.css"); .y{y:z}']);
  assert.deepEqual(compiled.imports.map((i) => i.href), ['a.css', 'b.css']);
  assert.deepEqual(compiled.stats.imports, compiled.imports);
  assert.equal(compiled.stats.ruleCount, 2);
  assert.equal(compiled.stats.sourceCount, 2);
  assert.deepEqual(compiled.rules.map((r) => r.selector), ['.x', '.y']);
});

test('m1047 splitTopLevelCss keeps escaped delimiters and parenthesised content together', () => {
  assert.deepEqual(splitTopLevelCss(String.raw`.a\,b, .c`, ','), [String.raw`.a\,b`, ' .c']);
  assert.deepEqual(splitTopLevelCss('url(data:a;b), x', ','), ['url(data:a;b)', ' x']);
});

test('m1047 r1 P2-1: comment glue space before `(` / `+` / `%` / `/` keeps media keywords and calc tokens separate', () => {
  const media = parseCssTextToRules('@media screen/**/and/**/(min-width:1px){a{b:c}}');
  assert.equal(media.rules[0].media, 'screen and (min-width:1px)');

  assert.equal(stripCssComments('calc(1px/**/+(/**/2px))'), 'calc(1px +( 2px))');
  assert.equal(stripCssComments('width:calc(100%/**/-/**/2px)'), 'width:calc(100% - 2px)');
  assert.equal(stripCssComments('background:linear-gradient(90deg,red 10%/**/,blue 90%)'), 'background:linear-gradient(90deg,red 10%,blue 90%)');

  // Non-gluing punctuation neighbours stay glued so comparison operators and selectors are unchanged
  assert.equal(stripCssComments('@media (width/*c*/>=100px){a{b:c}}'), '@media (width>=100px){a{b:c}}');
  assert.equal(stripCssComments('.a{color/*c*/:red; width/*c*/:1px}'), '.a{color:red; width:1px}');
  assert.equal(stripCssComments('.a/**/.b{x:y}'), '.a .b{x:y}');
});

test('m1047 r1 P2-2: @import layer/supports() tails preserve trailing media queries', () => {
  assert.deepEqual(parseCssImport('"x.css" layer screen'), { href: 'x.css', media: null });
  assert.deepEqual(parseCssImport('url(x.css) supports(display:grid) screen'), {
    href: 'x.css',
    media: 'screen',
  });
  assert.deepEqual(parseCssImport('url(x.css) layer supports(display:grid) screen'), {
    href: 'x.css',
    media: 'screen',
  });
  assert.deepEqual(parseCssImport('"a.css" layer base supports(selector(.a > .b)) screen and (max-width: 900px)'), {
    href: 'a.css',
    media: 'screen and (max-width: 900px)',
  });
  assert.deepEqual(parseCssImport('"a.css" layer app.components supports(display: grid) print, screen'), {
    href: 'a.css',
    media: 'print, screen',
  });
  assert.deepEqual(parseCssImport('"a.css" supports(display: grid)'), { href: 'a.css', media: null });
  assert.deepEqual(parseCssImport('"a.css" layer base'), { href: 'a.css', media: null });
  assert.equal(parseCssImport('"a.css" supports(display: grid'), null);

  const parsed = parseCssTextToRules('@import "a.css" layer supports(display:grid) screen; @import url(b.css) layer theme screen and (min-width: 600px); .x{y:z}');
  assert.deepEqual(parsed.imports.map((i) => [i.href, i.media]), [
    ['a.css', 'screen'],
    ['b.css', 'screen and (min-width: 600px)'],
  ]);
  assert.deepEqual(parsed.rules.map((r) => r.selector), ['.x']);
});

test('m1047 r2 P2-1: @import inside @supports (and parentMedia option) is skipped and counted', () => {
  const supportsOnly = parseCssTextToRules('@supports (display:grid) { @import "a.css"; }');
  assert.deepEqual(supportsOnly.imports, []);
  assert.equal(supportsOnly.skippedRules, 1);
  assert.ok(supportsOnly.parseErrors.some((e) => e.includes('nested @import skipped')));

  const mixed = parseCssTextToRules('@supports (display:grid) { @import "a.css"; .in{color:red} } @import "top.css"; @media screen { @supports (display:flex) { @import "deep.css"; } }');
  assert.deepEqual(mixed.imports, [{ href: 'top.css', media: null, order: 0 }]);
  assert.equal(mixed.skippedRules, 2);
  assert.deepEqual(mixed.rules.map((r) => r.selector), ['.in']);

  const withParentMedia = parseCssTextToRules('@import "a.css"; .x{y:z}', { parentMedia: 'print' });
  assert.deepEqual(withParentMedia.imports, []);
  assert.equal(withParentMedia.skippedRules, 1);
  assert.deepEqual(withParentMedia.rules.map((r) => [r.selector, r.media]), [['.x', 'print']]);
});

test('m1047 r2 P2-2: imports[].order is distinct and monotonically increasing across imports and sources', () => {
  const parsed = parseCssTextToRules('@import "a.css"; @import "b.css"; .x{y:z} @import "c.css"; .y{y:z} @import "d.css";');
  assert.deepEqual(parsed.imports.map((i) => [i.href, i.order]), [
    ['a.css', 0],
    ['b.css', 1],
    ['c.css', 2],
    ['d.css', 3],
  ]);
  assert.equal(parsed.nextImportOrder, 4);
  assert.deepEqual(parsed.rules.map((r) => r.order), [0, 1]);

  const offset = parseCssTextToRules('@import "e.css";', { startImportOrder: parsed.nextImportOrder });
  assert.deepEqual(offset.imports.map((i) => [i.href, i.order]), [['e.css', 4]]);

  const compiled = compileCssTextsToRules([
    '@import "a.css"; @import "b.css";',
    '',
    '@import "c.css"; .x{y:z} @import "d.css";',
    '@import url("e.css") screen;',
  ]);
  assert.deepEqual(compiled.imports.map((i) => [i.href, i.order]), [
    ['a.css', 0],
    ['b.css', 1],
    ['c.css', 2],
    ['d.css', 3],
    ['e.css', 4],
  ]);
  assert.deepEqual(compiled.imports.map((i) => i.order), compiled.imports.map((_, idx) => idx));
  assert.equal(new Set(compiled.imports.map((i) => i.order)).size, compiled.imports.length);
});
