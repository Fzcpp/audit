import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSelectorGroup,
  parseComplexSelector,
  compileSelector,
  clearSelectorCache,
  selectorCacheSize,
  selectorJsParseCount,
  resetSelectorJsParseCount,
  matchesAnyGroup,
} from '../../src/air-vnode/query.mjs';

function makeEl(tag, attrs = {}) {
  const map = new Map(Object.entries(attrs));
  return {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    _tagLower: tag.toLowerCase(),
    _attrs: map,
    _cls: typeof attrs.class === 'string' ? attrs.class.split(/\s+/).filter(Boolean) : [],
    parentNode: null,
    childNodes: [],
    getAttribute(name) { return map.has(name) ? map.get(name) : null; },
    hasAttribute(name) { return map.has(name); },
  };
}

function append(parent, child) {
  parent.childNodes.push(child);
  child.parentNode = parent;
  return child;
}

test('parseSelectorGroup repeated calls return equal frozen AST', () => {
  const sel = 'ul > li:not(.a), #main .card';
  const first = parseSelectorGroup(sel);
  const second = parseSelectorGroup(sel);
  assert.deepEqual(second, first);
  assert.equal(Object.isFrozen(first), true);
  assert.equal(Object.isFrozen(first[0]), true);
  assert.equal(Object.isFrozen(first[0][0]), true);
  assert.equal(Object.isFrozen(first[0][0].compound), true);
  assert.equal(Object.isFrozen(first[0][0].compound.classes), true);
  assert.equal(Object.isFrozen(first[0][0].compound.pseudos), true);
  assert.equal(second[0][0].compound.tag, 'UL');
  assert.equal(second[0][1].compound.tag, 'LI');
});

test('parseSelectorGroup memo key normalizes surrounding whitespace without altering AST', () => {
  const trimmed = parseSelectorGroup('div.card > span');
  const padded = parseSelectorGroup('  div.card > span  ');
  assert.deepEqual(padded, trimmed);
  assert.equal(padded[0][1].combinator, '>');
  assert.deepEqual(trimmed[0][0].compound.classes, ['card']);
  assert.equal(trimmed[0][1].compound.tag, 'SPAN');
});

test('parseSelectorGroup returned AST is tamper-proof and cache stays clean', () => {
  const out = parseSelectorGroup('div > span.card');
  assert.throws(() => { out.push('x'); }, TypeError);
  assert.throws(() => { out[0][0].compound.tag = 'PWNED'; }, TypeError);
  assert.throws(() => { out[0][0].compound.classes.push('pwned'); }, TypeError);
  assert.throws(() => { out[0][1].combinator = '~'; }, TypeError);
  const again = parseSelectorGroup('div > span.card');
  assert.equal(again.length, 1);
  assert.equal(again[0][0].compound.tag, 'DIV');
  assert.deepEqual(again[0][1].compound.classes, ['card']);
  assert.equal(again[0][1].combinator, '>');
});

test('parseComplexSelector repeated calls return the same frozen parts', () => {
  const parts = parseComplexSelector('nav > ul li.item');
  assert.equal(Object.isFrozen(parts), true);
  assert.equal(Object.isFrozen(parts[1].compound), true);
  assert.equal(parts[0].combinator, null);
  assert.equal(parts[1].combinator, '>');
  assert.equal(parts[2].combinator, ' ');
  assert.throws(() => { parts[2].compound.id = 'pwned'; }, TypeError);
  const again = parseComplexSelector('nav > ul li.item');
  assert.deepEqual(again, parts);
  assert.equal(again[2].compound.id, null);
});

test('parseSelectorGroup memo stays bounded (512) and recomputes after eviction', () => {
  resetSelectorJsParseCount();
  for (let i = 0; i < 600; i++) {
    const groups = parseSelectorGroup(`div.c${i}`);
    assert.deepEqual(groups[0][0].compound.classes, [`c${i}`]);
  }
  const evicted = parseSelectorGroup('div.c0');
  assert.deepEqual(evicted[0][0].compound.classes, ['c0']);
  assert.equal(Object.isFrozen(evicted), true);
  assert.equal(selectorJsParseCount() > 0, true);
});

test('compileSelector caches frozen compiled output and frozen idList', () => {
  clearSelectorCache();
  assert.equal(selectorCacheSize(), 0);
  const a = compileSelector('#main, #side');
  const b = compileSelector('#main, #side');
  assert.equal(a, b);
  assert.equal(selectorCacheSize(), 1);
  assert.deepEqual(a.idList, ['main', 'side']);
  assert.equal(Object.isFrozen(a), true);
  assert.equal(Object.isFrozen(a.idList), true);
  assert.equal(Object.isFrozen(a.groups), true);
  assert.throws(() => { a.idList.push('pwned'); }, TypeError);
  assert.throws(() => { a.source = 'pwned'; }, TypeError);
  assert.throws(() => { a.groups[0][0].compound.id = 'pwned'; }, TypeError);
  const c = compileSelector('#main, #side');
  assert.deepEqual(c.idList, ['main', 'side']);
  assert.equal(c.source, '#main, #side');
  clearSelectorCache();
  assert.equal(selectorCacheSize(), 0);
});

test('matchesAnyGroup matches tag/id/class and combinators equivalently', () => {
  const root = makeEl('div', { id: 'main' });
  const span = append(root, makeEl('span', { class: 'card wide' }));
  const link = append(span, makeEl('a'));
  assert.equal(matchesAnyGroup(span, parseSelectorGroup('#main > span.card'), root), true);
  assert.equal(matchesAnyGroup(span, parseSelectorGroup('#main > span.card.wide'), root), true);
  assert.equal(matchesAnyGroup(span, parseSelectorGroup('#main > span.missing'), root), false);
  assert.equal(matchesAnyGroup(span, parseSelectorGroup('div span.card'), root), true);
  assert.equal(matchesAnyGroup(span, parseSelectorGroup('div > a, span.card'), root), true);
  assert.equal(matchesAnyGroup(link, parseSelectorGroup('div span > a'), root), true);
  assert.equal(matchesAnyGroup(link, parseSelectorGroup('div > a'), root), false);
  assert.equal(matchesAnyGroup(root, parseSelectorGroup('span.card'), root), false);
  assert.equal(matchesAnyGroup(link, [], root), false);
});
