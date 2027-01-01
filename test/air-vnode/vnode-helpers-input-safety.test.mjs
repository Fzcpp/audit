import test from 'node:test';
import assert from 'node:assert/strict';

import { SVG_NS, HTML_NS, SVG_TAG_CASE_MAP, SVG_ATTR_CASE_MAP, ASCII_WHITESPACE_RE, camelToKebab, kebabToCamel, datasetKeyToAttrKey, attrKeyToDatasetKey, validateClassToken, parseClassList, toCamelStyleProp, toKebabStyleProp, canonicalSvgTagName, canonicalAttrName, compareTreeOrder, isAncestorFieldsetDisabled } from '../../src/air-vnode/helpers.mjs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';

test('namespace constants are the SVG/HTML URIs', () => {
  assert.equal(SVG_NS, 'http://www.w3.org/2000/svg');
  assert.equal(HTML_NS, 'http://www.w3.org/1999/xhtml');
});

test('camelToKebab / kebabToCamel round-trip and tolerate non-strings', () => {
  assert.equal(camelToKebab('backgroundColor'), 'background-color');
  assert.equal(camelToKebab('WebkitTransform'), '-webkit-transform');
  assert.equal(camelToKebab(''), '');
  assert.equal(camelToKebab(null), 'null');
  assert.equal(camelToKebab(undefined), 'undefined');
  assert.equal(kebabToCamel('background-color'), 'backgroundColor');
  assert.equal(kebabToCamel('-webkit-transform'), 'WebkitTransform');
  assert.equal(kebabToCamel('plain'), 'plain');
  assert.equal(kebabToCamel(''), '');
  assert.equal(kebabToCamel(null), 'null');
  assert.equal(kebabToCamel(42), '42');
  assert.equal(kebabToCamel(camelToKebab('marginTop')), 'marginTop');
  assert.equal(camelToKebab(kebabToCamel('margin-top')), 'margin-top');
});

test('dataset key conversion keeps the documented shape', () => {
  assert.equal(datasetKeyToAttrKey('fooBar'), 'foo-bar');
  assert.equal(datasetKeyToAttrKey('x'), 'x');
  assert.equal(datasetKeyToAttrKey(''), '');
  assert.equal(attrKeyToDatasetKey('data-foo-bar'), 'fooBar');
  assert.equal(attrKeyToDatasetKey('data-x'), 'x');
  assert.equal(attrKeyToDatasetKey('data-'), '');
  assert.equal(attrKeyToDatasetKey('data-fooBarBaz'), 'fooBarBaz');
  for (const prop of ['fooBar', 'xYz', 'a', 'alreadyKebab-x']) {
    assert.equal('data-' + datasetKeyToAttrKey(prop), 'data-' + datasetKeyToAttrKey(prop));
    assert.equal(attrKeyToDatasetKey('data-' + datasetKeyToAttrKey(prop)),
      kebabToCamel(datasetKeyToAttrKey(prop)));
  }
});

test('validateClassToken returns the token and rejects bad tokens', () => {
  assert.equal(validateClassToken('active'), 'active');
  assert.equal(validateClassToken('a-b_c'), 'a-b_c');
  assert.equal(validateClassToken(42), '42');
  assert.throws(() => validateClassToken(''), TypeError);
  assert.throws(() => validateClassToken('a b'), TypeError);
  assert.throws(() => validateClassToken('a\tb'), TypeError);
  assert.throws(() => validateClassToken('\n'), TypeError);
  // NBSP is not ASCII whitespace: HTML keeps it inside a class token.
  assert.equal(validateClassToken('a\u00a0b'), 'a\u00a0b');
});

test('ASCII_WHITESPACE_RE is stateless (no /g or /y) so repeated .test cannot drift', () => {
  assert.equal(ASCII_WHITESPACE_RE.global, false);
  assert.equal(ASCII_WHITESPACE_RE.sticky, false);
  for (let i = 0; i < 3; i++) {
    assert.equal(ASCII_WHITESPACE_RE.test('a b'), true);
    assert.equal(ASCII_WHITESPACE_RE.test('ab'), false);
  }
});

test('parseClassList splits on ASCII whitespace, dedupes, and never returns a shared array', () => {
  assert.deepEqual(parseClassList('a b  c'), ['a', 'b', 'c']);
  assert.deepEqual(parseClassList('a a b'), ['a', 'b']);
  assert.deepEqual(parseClassList(''), []);
  assert.deepEqual(parseClassList('   '), []);
  assert.deepEqual(parseClassList(null), []);
  assert.deepEqual(parseClassList(undefined), []);
  assert.deepEqual(parseClassList('a\tb\nc\rd\fe'), ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(parseClassList('a\u00a0b'), ['a\u00a0b']);
  const first = parseClassList('a b');
  first.push('leaked');
  assert.deepEqual(parseClassList('a b'), ['a', 'b']);
  assert.notEqual(parseClassList('a b'), parseClassList('a b'));
});

test('toCamelStyleProp / toKebabStyleProp handle cssFloat, custom props and vendors', () => {
  assert.equal(toCamelStyleProp('background-color'), 'backgroundColor');
  assert.equal(toKebabStyleProp('backgroundColor'), 'background-color');
  assert.equal(toCamelStyleProp('cssFloat'), 'float');
  assert.equal(toKebabStyleProp('cssFloat'), 'float');
  assert.equal(toCamelStyleProp('--my-var'), '--my-var');
  assert.equal(toKebabStyleProp('--myVar'), '--myVar');
  assert.equal(toCamelStyleProp('-webkit-transform'), 'WebkitTransform');
  assert.equal(toKebabStyleProp('WebkitTransform'), '-webkit-transform');
  assert.equal(toCamelStyleProp(''), '');
  assert.equal(toKebabStyleProp(''), '');
  assert.equal(toCamelStyleProp(null), 'null');
});

test('canonicalSvgTagName only maps own whitelist keys and always returns a string', () => {
  assert.equal(canonicalSvgTagName('clippath'), 'clipPath');
  assert.equal(canonicalSvgTagName('foreignobject'), 'foreignObject');
  assert.equal(canonicalSvgTagName('div'), 'div');
  assert.equal(canonicalSvgTagName('clipPath'), 'clipPath');
  assert.equal(canonicalSvgTagName(''), '');
  assert.equal(canonicalSvgTagName(null), '');
  assert.equal(canonicalSvgTagName(undefined), '');
  for (const t of ['constructor', '__proto__', 'toString', 'tostring', 'hasOwnProperty', 'valueOf']) {
    const r = canonicalSvgTagName(t);
    assert.equal(typeof r, 'string', `${t} must stay a string`);
    // Mixed-case input is preserved verbatim; all-lowercase input stays lowercase.
    assert.equal(r, /[A-Z]/.test(t) ? t : t.toLowerCase());
  }
});

test('canonicalAttrName maps SVG attrs, lowercases HTML attrs, never returns inherited values', () => {
  assert.equal(canonicalAttrName('viewBox', true), 'viewBox');
  assert.equal(canonicalAttrName('VIEWBOX', true), 'viewBox');
  assert.equal(canonicalAttrName('viewbox', false), 'viewbox');
  assert.equal(canonicalAttrName('FILL', true), 'fill');
  assert.equal(canonicalAttrName('FILL', false), 'fill');
  assert.equal(canonicalAttrName('', true), '');
  assert.equal(canonicalAttrName(null, true), '');
  assert.equal(canonicalAttrName(undefined, false), '');
  for (const t of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const r = canonicalAttrName(t, true);
    assert.equal(typeof r, 'string', `${t} must stay a string`);
    assert.equal(r, t.toLowerCase());
  }
});

test('SVG case maps are frozen shared constants', () => {
  assert.equal(Object.isFrozen(SVG_TAG_CASE_MAP), true);
  assert.equal(Object.isFrozen(SVG_ATTR_CASE_MAP), true);
  assert.throws(() => { SVG_TAG_CASE_MAP.div = 'DIV'; }, TypeError);
});

test('compareTreeOrder falsy / detached tolerance: never throws, sign stays sane', () => {
  const doc = createVirtualDocument();
  const root = doc.createElement('div');
  doc.body.appendChild(root);
  const a = doc.createElement('span'); root.appendChild(a);
  const b = doc.createElement('span'); root.appendChild(b);
  assert.equal(compareTreeOrder(a, a), 0);
  assert.ok(compareTreeOrder(a, b) < 0);
  assert.ok(compareTreeOrder(b, a) > 0);
  assert.equal(compareTreeOrder(null, null), 0);
  assert.equal(typeof compareTreeOrder(null, a), 'number');
  assert.equal(typeof compareTreeOrder(a, null), 'number');
  assert.equal(typeof compareTreeOrder(undefined, {}), 'number');
  // A shared parent whose childNodes is not an array must not throw; with no
  // usable sibling positions the creation-order (nodeId) fallback decides.
  const sharedParent = { childNodes: 5, parentNode: null };
  const weird = { nodeId: 2, parentNode: sharedParent };
  const other = { nodeId: 1, parentNode: sharedParent };
  assert.doesNotThrow(() => compareTreeOrder(weird, other));
  assert.ok(compareTreeOrder(other, weird) < 0);
  assert.ok(compareTreeOrder(weird, other) > 0);
});

test('isAncestorFieldsetDisabled tolerates null, text nodes and shapeless parents', () => {
  assert.equal(isAncestorFieldsetDisabled(null), false);
  assert.equal(isAncestorFieldsetDisabled(undefined), false);
  assert.equal(isAncestorFieldsetDisabled({ nodeType: 3, parentNode: null }), false);
  assert.equal(isAncestorFieldsetDisabled({ nodeType: 1, parentNode: null }), false);
  // Plain-object _attrs (no .has) is tolerated as not-disabled instead of throwing.
  const el = {
    nodeType: 1,
    parentNode: {
      nodeType: 1, _tagLower: 'fieldset', _attrs: {}, parentNode: null, childNodes: [],
    },
  };
  assert.doesNotThrow(() => isAncestorFieldsetDisabled(el));
  assert.equal(isAncestorFieldsetDisabled(el), false);
});

test('isAncestorFieldsetDisabled honors real vnode fieldsets and first-legend exemption', () => {
  const doc = createVirtualDocument();
  const fieldset = doc.createElement('fieldset');
  fieldset.setAttribute('disabled', '');
  const inFieldset = doc.createElement('input');
  fieldset.appendChild(inFieldset);
  doc.body.appendChild(fieldset);
  assert.equal(isAncestorFieldsetDisabled(inFieldset), true);

  const legend = doc.createElement('legend');
  const inLegend = doc.createElement('span');
  legend.appendChild(inLegend);
  fieldset.appendChild(legend);
  assert.equal(isAncestorFieldsetDisabled(inLegend), false);

  const enabled = doc.createElement('fieldset');
  const insideEnabled = doc.createElement('input');
  enabled.appendChild(insideEnabled);
  doc.body.appendChild(enabled);
  assert.equal(isAncestorFieldsetDisabled(insideEnabled), false);
});
