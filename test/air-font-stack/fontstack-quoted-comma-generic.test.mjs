import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FONT_STACK_ERROR,
  FontStackError,
  GENERIC_FONT_FAMILIES,
  resolveGenericFamily,
  parseFontFamilyList,
  createFontStack,
} from '../../src/air-font-stack/index.mjs';

function assertStackError(fn, code, message) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof FontStackError, `${message ?? ''}: expected FontStackError, got ${err && err.name}`);
    assert.equal(err.code, code);
    assert.equal(err.errorCode, code);
    return true;
  }, message);
}

test('mission example: quoted PingFang/Microsoft families strip quotes, generic kept', () => {
  assert.deepEqual(
    parseFontFamilyList('"PingFang SC", "Microsoft YaHei", sans-serif'),
    ['PingFang SC', 'Microsoft YaHei', 'sans-serif'],
  );
  const stack = createFontStack();
  assert.deepEqual(
    stack.resolveChain('"PingFang SC", "Microsoft YaHei", sans-serif').map((f) => f.family),
    ['PingFang SC', 'Microsoft YaHei', 'Arial'],
  );
});

test('quoted family containing a comma stays intact (no naive comma split)', () => {
  assert.deepEqual(parseFontFamilyList('"Foo, Bar", serif'), ['Foo, Bar', 'serif']);
  assert.deepEqual(
    parseFontFamilyList('"Foo, Bar, Baz", \'Qux, Quux\', monospace'),
    ['Foo, Bar, Baz', 'Qux, Quux', 'monospace'],
  );
  // A literal face whose family name contains a comma is reachable quoted.
  const face = { family: 'Foo, Bar', weight: 400, file: 'foo-bar.ttf' };
  const stack = createFontStack({ faces: [face] });
  assert.deepEqual(stack.resolveChain('"Foo, Bar", serif'), [face]);
});

test('escaped quotes inside quoted families are decoded and do not terminate the string', () => {
  assert.deepEqual(parseFontFamilyList('"A \\"quoted\\" name", serif'), ['A "quoted" name', 'serif']);
  assert.deepEqual(parseFontFamilyList("'It\\'s fine', serif"), ["It's fine", 'serif']);
  assert.deepEqual(parseFontFamilyList('"A\\\\B", serif'), ['A\\B', 'serif']);
  // Escaped comma inside an unquoted token also stays inside the family.
  assert.deepEqual(parseFontFamilyList('Foo\\, Bar, serif'), ['Foo, Bar', 'serif']);
  // Hex escapes decode inside and outside quotes.
  assert.deepEqual(parseFontFamilyList('"\\41 BC", serif'), ['ABC', 'serif']);
  assert.deepEqual(parseFontFamilyList(String.raw`s\65 rif`), ['serif']);
});

test('unquoted multi-word families collapse internal whitespace, no edge padding', () => {
  assert.deepEqual(parseFontFamilyList('Microsoft YaHei'), ['Microsoft YaHei']);
  assert.deepEqual(parseFontFamilyList('  Microsoft   YaHei  , serif '), ['Microsoft YaHei', 'serif']);
  assert.deepEqual(parseFontFamilyList('\tMicrosoft\f\r\n  YaHei\t'), ['Microsoft YaHei']);
  assert.deepEqual(parseFontFamilyList('Times  New   Roman'), ['Times New Roman']);
});

test('generic keywords serif/sans-serif/monospace/cursive/fantasy/system-ui are kept by the parser and resolve', () => {
  const generics = ['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui'];
  assert.deepEqual(parseFontFamilyList(generics.join(', ')), generics);
  const expected = {
    serif: 'Times New Roman',
    'sans-serif': 'Arial',
    monospace: 'Consolas',
    cursive: 'Comic Sans MS',
    fantasy: 'Impact',
    'system-ui': 'Segoe UI',
  };
  for (const [generic, concrete] of Object.entries(expected)) {
    assert.equal(resolveGenericFamily(generic), concrete, generic);
    assert.equal(GENERIC_FONT_FAMILIES[generic], concrete, generic);
  }
  const stack = createFontStack();
  for (const [generic, concrete] of Object.entries(expected)) {
    assert.deepEqual(stack.resolveChain(generic).map((f) => f.family), [concrete], generic);
  }
  // Generic matching is case-insensitive but the parser preserves the written casing.
  assert.deepEqual(parseFontFamilyList('SERIF, Sans-Serif, SYSTEM-UI'), ['SERIF', 'Sans-Serif', 'SYSTEM-UI']);
  assert.equal(resolveGenericFamily('SERIF'), 'Times New Roman');
  assert.deepEqual(stack.resolveChain('SERIF').map((f) => f.family), ['Times New Roman']);
  // Quoted generic names stay literal family names (CSS Fonts 4): no generic rewrite.
  assert.deepEqual(parseFontFamilyList('"serif", sans-serif'), ['serif', 'sans-serif']);
  assert.deepEqual(stack.resolveChain('"serif", sans-serif').map((f) => f.family), ['Arial']);
});

test('CSS-wide keywords are rejected as whole values and inside lists (M1346 contract)', () => {
  const wide = ['inherit', 'initial', 'unset'];
  for (const kw of wide) {
    assertStackError(() => parseFontFamilyList(kw), FONT_STACK_ERROR.INVALID_CSS_VALUE, kw);
    assertStackError(() => parseFontFamilyList(`  ${kw.toUpperCase()}  `), FONT_STACK_ERROR.INVALID_CSS_VALUE, kw);
    assertStackError(() => parseFontFamilyList(`Arial, ${kw}`), FONT_STACK_ERROR.INVALID_CSS_VALUE, kw);
    assertStackError(() => parseFontFamilyList(`${kw}, Arial`), FONT_STACK_ERROR.INVALID_CSS_VALUE, kw);
    assertStackError(() => parseFontFamilyList(`Arial, ${kw}, serif`), FONT_STACK_ERROR.INVALID_CSS_VALUE, kw);
    // Not generic families.
    assert.equal(resolveGenericFamily(kw), null, kw);
    assert.equal(Object.prototype.hasOwnProperty.call(GENERIC_FONT_FAMILIES, kw), false, kw);
  }
  // revert / revert-layer follow the same whole-declaration CSS-wide rule in this module.
  for (const kw of ['revert', 'revert-layer', 'REVERT']) {
    assertStackError(() => parseFontFamilyList(kw), FONT_STACK_ERROR.INVALID_CSS_VALUE, kw);
    assertStackError(() => parseFontFamilyList(`Arial, ${kw}`), FONT_STACK_ERROR.INVALID_CSS_VALUE, kw);
  }
  // resolveChain inherits the rejection for string input.
  const stack = createFontStack();
  for (const kw of wide) {
    assertStackError(() => stack.resolveChain(kw), FONT_STACK_ERROR.INVALID_CSS_VALUE, kw);
    assertStackError(() => stack.resolveChain(`Arial, ${kw}`), FONT_STACK_ERROR.INVALID_CSS_VALUE, kw);
  }
});

test('CSS-wide handling respects quoting and escapes: quoted or escaped forms stay literal names', () => {
  // Quoted "inherit" is a literal family name, not the CSS-wide keyword.
  assert.deepEqual(parseFontFamilyList('"inherit", Arial'), ['inherit', 'Arial']);
  assert.deepEqual(parseFontFamilyList("'initial', serif"), ['initial', 'serif']);
  const face = { family: 'inherit', weight: 400, file: 'lit-inherit.ttf' };
  const stack = createFontStack({ faces: [face] });
  assert.deepEqual(stack.resolveChain('"inherit"'), [face]);
  // Escaped unquoted spelling decodes to the literal name at parse level;
  // the wide-keyword check runs on the decoded unquoted token, so \\69 nherit is rejected too.
  assertStackError(() => parseFontFamilyList(String.raw`\69 nherit`), FONT_STACK_ERROR.INVALID_CSS_VALUE);
  assertStackError(() => parseFontFamilyList(String.raw`i\nitial`), FONT_STACK_ERROR.INVALID_CSS_VALUE);
  // Longer names merely containing a wide keyword as substring are ordinary families.
  assert.deepEqual(parseFontFamilyList('inheritance, initialFont, unsettled'), ['inheritance', 'initialFont', 'unsettled']);
  // Multi-token unquoted names that happen to start with a wide keyword are families, not wide values.
  assert.deepEqual(parseFontFamilyList('initial font'), ['initial font']);
});

test('EOF strings auto-close with commas intact while malformed lists stay rejected', () => {
  assert.deepEqual(parseFontFamilyList('"unterminated, serif'), ['unterminated, serif']);
  for (const value of [
    '"Foo, Bar",',
    '"Foo, Bar" extra',
    '"" , serif',
    '"Foo"Bar, serif',
  ]) {
    assertStackError(() => parseFontFamilyList(value), FONT_STACK_ERROR.INVALID_CSS_VALUE, value);
  }
});
