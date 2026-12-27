import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SelectorCompileError,
  parseSelectorText,
  compileSelector,
  normalizeMediaQuery,
  normalizeDeclaration,
} from '../../tools/air-compiler/selector-compile.mjs';

test('m631 escape-first identifiers decode per CSS Syntax', () => {
  assert.equal(parseSelectorText(String.raw`.\:`).selectors[0].compounds[0].parts[0].name, ':');
  assert.equal(parseSelectorText(String.raw`.\&a`).selectors[0].compounds[0].parts[0].name, '&a');
  assert.equal(parseSelectorText(String.raw`.\000026a`).selectors[0].compounds[0].parts[0].name, '&a');
  assert.equal(parseSelectorText(String.raw`.-\31 a`).selectors[0].compounds[0].parts[0].name, '-1a');
  assert.equal(compileSelector(String.raw`.-\31 a`).key, String.raw`.-\31 a`);
  assert.equal(compileSelector(String.raw`.\:`).key, String.raw`.\:`);
  assert.equal(compileSelector(String.raw`.\000026a`).key, String.raw`.\&a`);
  assert.deepEqual(
    parseSelectorText(compileSelector(String.raw`.\000026a`).key),
    parseSelectorText(String.raw`.\000026a`),
  );
  // A lone '-' (raw or escaped) still fails: it does not start an ident.
  assert.throws(() => parseSelectorText('.-'), SelectorCompileError);
  assert.throws(() => parseSelectorText(String.raw`.\-`), SelectorCompileError);
  // Raw leading-dash digit forms stay valid (pre-existing behaviour).
  assert.equal(compileSelector('.-1a').key, String.raw`.-\31 a`);
});

test('m631 descending MQ4 range chains fold to min/max bounds', () => {
  assert.deepEqual(normalizeMediaQuery('(900px >= width >= 600px)'), { minWidth: 600, maxWidth: 900 });
  assert.deepEqual(normalizeMediaQuery('(900px > width > 600px)'), { minWidth: 600, maxWidth: 900 });
  assert.deepEqual(normalizeMediaQuery('(900px >= height >= 400px)'), { minHeight: 400, maxHeight: 900 });
  // Same-direction chains remain invalid and unsupported.
  assert.deepEqual(
    normalizeMediaQuery('(600px <= width <= 900px)'),
    { minWidth: 600, maxWidth: 900 },
  );
  assert.deepEqual(
    normalizeMediaQuery('(900px <= width >= 600px)'),
    { unsupported: ['(900px <= width >= 600px)'] },
  );
});

test('m631 percentage color channels use CSS Color 4 reference scales', () => {
  // oklab: 100% a/b = 0.4; oklab(0.5 0.2 0) numeric path is the oracle.
  assert.deepEqual(
    normalizeDeclaration('color', 'oklab(0.5 50% 0)').normalized,
    normalizeDeclaration('color', 'oklab(0.5 0.2 0)').normalized,
  );
  // oklch: 100% chroma = 0.4.
  assert.deepEqual(
    normalizeDeclaration('color', 'oklch(0.5 50% 180)').normalized,
    normalizeDeclaration('color', 'oklch(0.5 0.2 180)').normalized,
  );
  // lab: 100% a/b = +/-125.
  assert.deepEqual(
    normalizeDeclaration('color', 'lab(50% 100% 0)').normalized,
    normalizeDeclaration('color', 'lab(50% 125 0)').normalized,
  );
  // lch: 100% chroma = 150.
  assert.deepEqual(
    normalizeDeclaration('color', 'lch(50% 100% 180)').normalized,
    normalizeDeclaration('color', 'lch(50% 150 180)').normalized,
  );
  // Numeric (non-percent) forms are unchanged.
  assert.deepEqual(normalizeDeclaration('color', 'oklab(0.5 0 0)').normalized, { r: 99, g: 99, b: 99, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'lab(50% 0 0)').normalized, { r: 119, g: 119, b: 119, a: 1 });
});

test('m631 none color channels normalize to 0, none alpha stays other', () => {
  assert.deepEqual(normalizeDeclaration('color', 'rgb(none 0 0)').normalized, { r: 0, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'hsl(none 100% 50%)').normalized, { r: 255, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'hsl(120 none 50%)').normalized, { r: 128, g: 128, b: 128, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'oklch(none 0 none)').normalized, { r: 0, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'oklab(50% none 0)').normalized, { r: 99, g: 99, b: 99, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'lab(none 0 0)').normalized, { r: 0, g: 0, b: 0, a: 1 });
  assert.deepEqual(normalizeDeclaration('color', 'color(srgb none 0 0)').normalized, { r: 0, g: 0, b: 0, a: 1 });
  assert.equal(normalizeDeclaration('color', 'rgb(255 0 0 / none)').kind, 'other');
  assert.equal(normalizeDeclaration('color', 'oklch(0.5 0 0 / none)').kind, 'other');
});

test('m631 container query length units are preserved like modern viewport units', () => {
  for (const unit of ['cqw', 'cqh', 'cqi', 'cqb', 'cqmin', 'cqmax']) {
    assert.deepEqual(
      normalizeDeclaration('width', `10${unit}`).normalized,
      { value: 10, unit },
      unit,
    );
  }
});
