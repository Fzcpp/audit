import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compileSelector,
  normalizeDeclaration,
  normalizeMediaQuery,
} from '../../tools/air-compiler/selector-compile.mjs';
import { isRuntimeUnsupportedColorValue } from '../../tools/air-compiler/rule-adapter.mjs';

function attrValue(selectorText) {
  return compileSelector(selectorText).ast.selectors[0].compounds[0].parts[0].value;
}

test('m647 quoted strings decode CSS hex escapes per CSS Syntax', () => {
  assert.equal(attrValue(String.raw`[data-x="\61 bc"]`), 'abc');
  assert.equal(attrValue(String.raw`[data-x="a\62 c"]`), 'abc');
  assert.equal(attrValue(String.raw`[data-x='\27 ']`) , "'");
  assert.equal(attrValue(String.raw`[data-x="\\"]`), '\\');
  assert.equal(attrValue(String.raw`[data-x="a\"b"]`), 'a"b');
  assert.equal(normalizeDeclaration('content', String.raw`"\61 bc"`).normalized, 'abc');
  assert.equal(normalizeDeclaration('content', String.raw`"a\"b"`).normalized, 'a"b');
  const lang = compileSelector(String.raw`:lang("\65 n")`);
  assert.equal(lang.key, ':lang(en)');
  assert.equal(lang.ast.selectors[0].compounds[0].parts[0].arg.languages[0], 'en');
  assert.equal(compileSelector(lang.key).key, ':lang(en)');
});

test('m647 nth specificity adds the of-S maximum (Selectors 4)', () => {
  assert.deepEqual(compileSelector('li:nth-child(2n of .x)').specificity, [0, 2, 1]);
  assert.deepEqual(compileSelector('li:nth-child(2n of #x)').specificity, [1, 1, 1]);
  assert.deepEqual(compileSelector('li:nth-child(2n of div.a)').specificity, [0, 2, 2]);
  assert.deepEqual(compileSelector('li:nth-child(2n of .x > #y)').specificity, [1, 2, 1]);
  assert.deepEqual(compileSelector('li:nth-child(2n of .x, #y)').specificity, [1, 1, 1]);
  assert.deepEqual(compileSelector('li:nth-child(2n)').specificity, [0, 1, 1]);
});

test('m647 exact media chains fold to one value or fail closed', () => {
  assert.deepEqual(normalizeMediaQuery('(width = 600px)'), { minWidth: 600, maxWidth: 600 });
  assert.deepEqual(normalizeMediaQuery('(600px = width = 600px)'), { minWidth: 600, maxWidth: 600 });
  assert.deepEqual(
    normalizeMediaQuery('(600px = width = 900px)'),
    { unsupported: ['(600px = width = 900px)'] },
  );
  assert.deepEqual(
    normalizeMediaQuery('(600px <= width = 900px)'),
    { unsupported: ['(600px <= width = 900px)'] },
  );
  assert.deepEqual(
    normalizeMediaQuery('(width = 600px) and (width = 900px)'),
    { unsupported: ['(width = 600px) and (width = 900px)'] },
  );
  assert.deepEqual(normalizeMediaQuery('(width: 600px) and (width: 900px)'), {
    unsupported: ['(width: 600px) and (width: 900px)'],
  });
});

test('m647 scientific-notation numbers parse in lengths, units and media', () => {
  assert.deepEqual(normalizeDeclaration('width', '1e2px').normalized, { value: 100, unit: 'px' });
  assert.deepEqual(normalizeDeclaration('width', '1.5e1px').normalized, { value: 15, unit: 'px' });
  assert.deepEqual(normalizeDeclaration('opacity', '1e-3').normalized, { value: 0.001, unit: '' });
  assert.deepEqual(normalizeMediaQuery('(min-width: 6e2px)'), { minWidth: 600 });
  assert.deepEqual(normalizeMediaQuery('(6e2px <= width <= 9e2px)'), { minWidth: 600, maxWidth: 900 });
});

test('m647 hwb colors normalize per CSS Color 4', () => {
  assert.deepEqual(normalizeDeclaration('color', 'hwb(120 0% 0%)').normalized, { r: 0, g: 255, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'hwb(0 100% 0%)').normalized, { r: 255, g: 255, b: 255, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'hwb(0 0% 100%)').normalized, { r: 0, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'hwb(120 60% 60%)').normalized, { r: 128, g: 128, b: 128, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'hwb(120 0% 0% / 0.5)').normalized, { r: 0, g: 255, b: 0, a: 0.5 });
  assert.deepEqual(normalizeDeclaration('color', 'hwb(none none none)').normalized, { r: 255, g: 0, b: 0, a: 1 });
  assert.equal(normalizeDeclaration('color', 'hwb(120, 0%, 0%)').kind, 'other');
  assert.equal(normalizeDeclaration('color', 'hwb(120 0% 0% / none)').kind, 'other');
  assert.equal(isRuntimeUnsupportedColorValue('hwb(120 0% 0%)'), true);
});
