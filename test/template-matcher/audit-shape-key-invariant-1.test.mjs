import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  analyzeShapeKeys,
  componentShapeKey,
  computeBaseShapeKeys,
  computeShapeKeys,
  normalizeClasses,
  parseHtmlFragmentTree,
  parseShapeSignature,
  sha256Hex,
  shapeKeysFromSignature,
  tagShapeKey,
} from '../../src/template-matcher/shape-key.mjs';

const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const EMPTY_KEYS = {
  tagShapeSignature: 'root()',
  tagShapeKey: 'root()',
  componentShapeSignature: 'root()',
  componentShapeKey: 'cs_87eebeb844805082',
  elementCount: 0,
};

test('null options are treated as empty options on every entry point', () => {
  assert.equal(computeShapeKeys('<div></div>', null).tagShapeKey, 'root(div())');
  assert.equal(computeShapeKeys({ tagName: 'div' }, null).tagShapeKey, 'root(div())');
  assert.equal(computeShapeKeys('<div class="is-selected card"></div>', null).componentShapeSignature, 'root(div.card.is-selected())');
  assert.equal(computeBaseShapeKeys({ tagName: 'div', classes: ['card'] }, null).componentShapeSignature, 'root(div.card())');
  assert.equal(shapeKeysFromSignature('root(div())', null).tagShapeKey, 'root(div())');
  assert.equal(tagShapeKey(null, null), 'root()');
  assert.equal(componentShapeKey(null, null), EMPTY_KEYS.componentShapeKey);
  assert.equal(analyzeShapeKeys(null, null).tagShapeKey, 'root()');
});

test('hostile String coercion never escapes sha256Hex / parseShapeSignature / normalizeClasses', () => {
  const hostile = { [Symbol.toPrimitive]() { throw new Error('boom'); } };
  assert.equal(sha256Hex(hostile), EMPTY_SHA);
  assert.equal(sha256Hex(hostile), createHash('sha256').update('', 'utf8').digest('hex'));
  assert.throws(() => parseShapeSignature(hostile), /invalid shape signature/);
  assert.deepEqual(normalizeClasses(hostile), []);
  assert.deepEqual(computeShapeKeys({ get tag() { throw new Error('boom'); } }), EMPTY_KEYS);
});

test('throwing getters and proxies degrade to empty shapes instead of propagating', () => {
  assert.deepEqual(computeShapeKeys({ get tagName() { throw new Error('boom'); } }), EMPTY_KEYS);
  const proxied = new Proxy({ tagName: 'div' }, { get() { throw new Error('proxy-boom'); } });
  assert.deepEqual(computeShapeKeys(proxied), EMPTY_KEYS);
  assert.deepEqual(
    computeShapeKeys({ tagName: 'div', get children() { throw new Error('boom'); } }).tagShapeKey,
    'root(div())',
  );
  assert.deepEqual(
    shapeKeysFromSignature({ tag: 'root', children: [{ get tag() { throw new Error('boom'); }, classes: [], children: [] }] }),
    EMPTY_KEYS,
  );
});

test('non-tag-like tags (Symbol, boolean, object) drop instead of stringifying', () => {
  assert.equal(computeShapeKeys({ tagName: Symbol('x') }).tagShapeKey, 'root()');
  assert.equal(computeShapeKeys({ tagName: true }).tagShapeKey, 'root()');
  assert.equal(computeShapeKeys({ tagName: { toString: () => 'div' } }).tagShapeKey, 'root()');
  assert.equal(computeShapeKeys({ tag: 123, children: [] }).tagShapeKey, 'root(123())');
  assert.equal(computeShapeKeys({ tagName: 10n }).tagShapeKey, 'root(10())');
});

test('NaN/Infinity class tokens are dropped; -0/BigInt/boolean stringify deterministically', () => {
  const got = normalizeClasses([NaN, Infinity, -Infinity, -0, 1n, true, undefined, null, 'card'], null, { statePrefixes: [], keepNumericClasses: true });
  assert.deepEqual(got, ['0', '1', 'card', 'true']);
  assert.deepEqual(normalizeClasses([NaN, 'card'], null, { statePrefixes: [] }), ['card']);
});

test('frozen and global RegExp dynamicTokens never throw and preserve lastIndex', () => {
  assert.deepEqual(normalizeClasses('card anim-glow', Object.freeze(/^anim-/), { statePrefixes: [] }), ['card']);
  const g = /^anim-/g;
  g.lastIndex = 3;
  assert.deepEqual(normalizeClasses('anim-glow card', g, { statePrefixes: [] }), ['card']);
  assert.equal(g.lastIndex, 3);
  const frozenGlobal = Object.freeze(/^anim-/g);
  assert.deepEqual(normalizeClasses('anim-glow card', frozenGlobal, { statePrefixes: [] }), ['card']);
});

test('throwing dynamic predicate is treated as non-matching', () => {
  assert.deepEqual(
    normalizeClasses('card dyn', () => { throw new Error('boom'); }, { statePrefixes: [] }),
    ['card', 'dyn'],
  );
});

test('statePrefixes accepts a single string and rejects non-iterables without throwing', () => {
  assert.deepEqual(normalizeClasses('card index is-x', null, { statePrefixes: 'is-' }), ['card', 'index']);
  assert.deepEqual(normalizeClasses('card', null, { statePrefixes: 42 }), ['card']);
  assert.deepEqual(normalizeClasses('card is-x', null, { statePrefixes: null }), ['card', 'is-x']);
  assert.deepEqual(normalizeClasses('card is-x', null, { statePrefixes: new Set(['is-']) }), ['card']);
});

test('cyclic dynamicTokens terminate', () => {
  const cyclic = [];
  cyclic.push(cyclic);
  assert.deepEqual(normalizeClasses('card', cyclic, { statePrefixes: [] }), ['card']);
  const cyclicObj = {};
  cyclicObj.tokens = cyclicObj;
  assert.deepEqual(normalizeClasses('card', cyclicObj, { statePrefixes: [] }), ['card']);
});

test('parseHtmlFragmentTree tolerates null/malformed tokens and missing attrs', () => {
  assert.deepEqual(parseHtmlFragmentTree([null, undefined, 42, 'x']), { tag: '#root', attrs: [], children: [] });
  const tree = parseHtmlFragmentTree([{ type: 'open', tag: 'div' }]);
  assert.equal(tree.children.length, 1);
  assert.equal(tree.children[0].tag, 'div');
  assert.deepEqual(tree.children[0].attrs, []);
  assert.equal(parseHtmlFragmentTree([{ type: 'open', tag: Symbol('x') }]).children.length, 0);
  assert.equal(parseHtmlFragmentTree([{ type: 'open', tag: true }]).children.length, 0);
});

test('prototype-adjacent tag names nest correctly and never pollute Object.prototype', () => {
  assert.equal(
    computeShapeKeys('<div><__proto__><span></span></__proto__></div>').tagShapeKey,
    'root(div(__proto__(span())))',
  );
  assert.equal(
    computeShapeKeys('<div><constructor><span></span></constructor></div>').tagShapeKey,
    'root(div(constructor(span())))',
  );
  assert.equal(
    computeShapeKeys('<div><__defineGetter__><span></span></__defineGetter__></div>').tagShapeKey,
    'root(div(__definegetter__(span())))',
  );
  assert.equal({}.tagShapeSignature, undefined);
  assert.equal({}.tagShapeKey, undefined);
});

test('shapeKeysFromSignature tolerates null/non-object/null children without throwing', () => {
  assert.deepEqual(shapeKeysFromSignature(null), EMPTY_KEYS);
  assert.deepEqual(shapeKeysFromSignature(undefined), EMPTY_KEYS);
  assert.deepEqual(shapeKeysFromSignature(42), EMPTY_KEYS);
  assert.deepEqual(shapeKeysFromSignature({ tag: 'root', classes: [], children: [null, undefined, 42] }), EMPTY_KEYS);
  assert.deepEqual(
    shapeKeysFromSignature({ tag: 'root', children: [{ tag: 'span', classes: 'a b', children: [] }] }).componentShapeSignature,
    'root(span.a.b())',
  );
});

test('cyclic and over-deep descriptor graphs are depth-capped, not stack overflows', () => {
  const cyclic = { tag: 'div' };
  cyclic.children = [cyclic];
  const cyclicKeys = computeShapeKeys(cyclic);
  assert.equal(cyclicKeys.elementCount, 512);
  assert.ok(cyclicKeys.tagShapeKey.startsWith('root(div(div(div('));
});

test('over-deep HTML fragments are depth-capped', () => {
  const keys = computeShapeKeys('<div>'.repeat(600));
  assert.equal(keys.elementCount, 512);
});

test('over-deep signatures fail with a structured invalid-signature error', () => {
  const deep = `root(${ 'div('.repeat(600) }${ ')'.repeat(600) })`;
  assert.throws(() => parseShapeSignature(deep), /invalid shape signature.*nesting too deep/);
});

test('signature parser treats tabs as whitespace separators', () => {
  assert.equal(parseShapeSignature('root(div\t())').children[0].tag, 'div');
  assert.deepEqual(parseShapeSignature('root(div()\t)').children.length, 1);
});

test('valid documented behavior is unchanged', () => {
  assert.equal(sha256Hex('骑士 🎉 圣水'), createHash('sha256').update('骑士 🎉 圣水', 'utf8').digest('hex'));
  assert.equal(computeShapeKeys('<div class="b a b a">x</div>').componentShapeKey, computeShapeKeys('<div class="a b">x</div>').componentShapeKey);
  assert.deepEqual(normalizeClasses('card is-selected rarity-common 3 cost'), ['card', 'cost']);
  assert.equal(shapeKeysFromSignature('root(DIV.Box())').tagShapeKey, 'root(div())');
});
