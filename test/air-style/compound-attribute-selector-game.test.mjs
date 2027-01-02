/**
 * M1257: compound class + attribute + nth-child selectors used by runner
 * click probes and game CSS (e.g. `.menu-btn.battle-cta[data-action="play"]`,
 * `.btn-primary[data-mode="single"]`, `#tutorial-start`,
 * `.card:nth-child(2n+1)`, `:not(.hidden)`, `[data-action]`).
 *
 * Covers the exact selector strings from game stylesheets against the
 * virtual-element shapes the engine produces: className strings, Map /
 * plain-object / array / NamedNodeMap-like attributes, DOMTokenList-like
 * classList objects (Set, Array, iterable, contains/item only), SVG-style
 * className objects, and parentElement-only trees. Helpers are local to
 * this file (no shared-fixture edits).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SelectorError,
  compareSpecificity,
  getAttribute,
  matchSelector,
  matches,
  parseSelectorList,
  specificityOf,
} from '../../src/air-style/selector.mjs';

let seq = 1;

function el(tagName, opts = {}) {
  const node = {
    nodeId: seq++,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
  };
  if (opts.id !== undefined) node.id = opts.id;
  return node;
}

function append(parent, child) {
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}

function textNode(text) {
  return {
    nodeId: seq++,
    tagName: '#TEXT',
    parentNode: null,
    childNodes: [],
    textContent: text,
    className: '',
    attributes: {},
  };
}

/** Node whose classes live only on a `classList` (no className string). */
function classListNode(tagName, classList, opts = {}) {
  return {
    nodeId: seq++,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    classList,
  };
}

function domTokenList(tokens) {
  return {
    length: tokens.length,
    contains: (t) => tokens.includes(t),
    item: (i) => tokens[i] ?? null,
    forEach: (cb) => tokens.forEach((t, i) => cb(t, i)),
    values: () => tokens.values(),
    [Symbol.iterator]: function* iter() { yield* tokens; },
    toString: () => tokens.join(' '),
  };
}

test('M1257 game compound class+attribute selectors match exactly', () => {
  const play = el('button', {
    className: 'menu-btn battle-cta',
    attributes: { 'data-action': 'play' },
  });
  const onlyMenu = el('button', {
    className: 'menu-btn',
    attributes: { 'data-action': 'play' },
  });
  const pause = el('button', {
    className: 'menu-btn battle-cta',
    attributes: { 'data-action': 'pause' },
  });
  const noAttr = el('button', { className: 'menu-btn battle-cta' });

  assert.equal(matches(play, '.menu-btn.battle-cta[data-action="play"]'), true);
  assert.equal(matches(play, ".menu-btn.battle-cta[data-action='play']"), true);
  assert.equal(matches(play, 'button.menu-btn.battle-cta[data-action=play]'), true);
  assert.equal(matches(play, '.menu-btn.battle-cta[data-action="Play"]'), false);
  assert.equal(matches(play, '[data-action]'), true);
  assert.equal(matches(onlyMenu, '.menu-btn.battle-cta[data-action="play"]'), false);
  assert.equal(matches(pause, '.menu-btn.battle-cta[data-action="play"]'), false);
  assert.equal(matches(noAttr, '.menu-btn.battle-cta[data-action="play"]'), false);
  assert.equal(matches(noAttr, '[data-action]'), false);

  const single = el('button', {
    className: 'btn-primary',
    attributes: { 'data-mode': 'single' },
  });
  assert.equal(matches(single, '.btn-primary[data-mode="single"]'), true);
  assert.equal(matches(single, ".btn-primary[data-mode='single']"), true);
  assert.equal(matches(single, '.btn-primary[data-mode="coop"]'), false);

  const start = el('button', { id: 'tutorial-start', className: 'btn' });
  assert.equal(matches(start, '#tutorial-start'), true);
  assert.equal(matches(start, 'button#tutorial-start.btn'), true);
  assert.equal(matches(start, '#tutorialStart'), false);
  assert.equal(matches(el('button', { id: 'other' }), '#tutorial-start'), false);

  // Type + classes + attribute + :not in one compound
  const visiblePlay = el('button', {
    className: 'menu-btn battle-cta',
    attributes: { 'data-action': 'play' },
  });
  const hiddenPlay = el('button', {
    className: 'menu-btn battle-cta hidden',
    attributes: { 'data-action': 'play' },
  });
  assert.equal(matches(visiblePlay, 'button.menu-btn.battle-cta[data-action="play"]:not(.hidden)'), true);
  assert.equal(matches(hiddenPlay, 'button.menu-btn.battle-cta[data-action="play"]:not(.hidden)'), false);
});

test('M1257 attribute operators ^= $= *= ~= |= and empty-value semantics', () => {
  const node = el('div', {
    attributes: { 'data-action': 'play-now', lang: 'en-US', 'data-tags': 'alpha beta gamma' },
  });
  assert.equal(matches(node, '[data-action^="pl"]'), true);
  assert.equal(matches(node, '[data-action^="lay"]'), false);
  assert.equal(matches(node, '[data-action$="now"]'), true);
  assert.equal(matches(node, '[data-action$="-now"]'), true);
  assert.equal(matches(node, '[data-action$="naw"]'), false);
  assert.equal(matches(node, '[data-action*="ay-n"]'), true);
  assert.equal(matches(node, '[data-action*="xyz"]'), false);
  assert.equal(matches(node, '[lang|="en"]'), true);
  assert.equal(matches(node, '[lang|="en-US"]'), true);
  assert.equal(matches(node, '[lang|="e"]'), false);
  assert.equal(matches(node, '[data-tags~=beta]'), true);
  assert.equal(matches(node, '[data-tags~=bet]'), false);

  // Empty substring/prefix/suffix values never match (CSS Selectors 4 §6.3)
  assert.equal(matches(node, '[data-action^=""]'), false);
  assert.equal(matches(node, '[data-action$=""]'), false);
  assert.equal(matches(node, '[data-action*=""]'), false);
  assert.equal(matches(node, '[data-tags~=""]'), false);
  assert.equal(matches(node, '[lang|=""]'), false);

  // Case flags: i folds ASCII case, s is explicitly sensitive
  assert.equal(matches(node, '[data-action="PLAY-NOW" i]'), true);
  assert.equal(matches(node, '[data-action="play-now"I]'), true);
  assert.equal(matches(node, '[data-action="PLAY-NOW" s]'), false);
  assert.equal(matches(node, '[data-action^="PL" i]'), true);
  assert.equal(matches(node, '[data-action$="NOW" i]'), true);
  assert.equal(matches(node, '[data-action*="AY-N" i]'), true);
  assert.equal(matches(node, '[data-action="play-now"  i  ]'), true);
  assert.equal(matches(node, '[  data-action  =  "play-now"  ]'), true);
  assert.equal(matches(node, '[DATA-ACTION="play-now"]'), true);
});

test('M1257 quoted attribute values may contain =, ], spaces, commas and >', () => {
  const eq = el('div', { attributes: { 'data-expr': 'a=b' } });
  assert.equal(matches(eq, '[data-expr="a=b"]'), true);
  assert.equal(matches(eq, "[data-expr='a=b']"), true);

  const bracket = el('div', { attributes: { 'data-x': 'a]b' } });
  assert.equal(matches(bracket, '[data-x="a]b"]'), true);

  const spaced = el('div', { attributes: { 'data-x': 'a b c' } });
  assert.equal(matches(spaced, '[data-x="a b c"]'), true);
  assert.equal(matches(spaced, '[data-x="a b"]'), false);

  const comma = el('div', { attributes: { 'data-x': 'a,b' } });
  assert.equal(matches(comma, '[data-x="a,b"], span'), true);
  assert.equal(matches(comma, 'span, [data-x="a,b"]'), true);

  const gt = el('div', { attributes: { 'data-x': 'a>b' } });
  assert.equal(matches(gt, 'div[data-x="a>b"]'), true);

  const quoteInValue = el('div', { attributes: { 'data-x': "it's" } });
  assert.equal(matches(quoteInValue, `[data-x="it's"]`), true);

  const escaped = el('div', { attributes: { 'data-x': 'a"b' } });
  assert.equal(matches(escaped, '[data-x="a\\"b"]'), true);

  // Unquoted and quoted spellings of the same value are equivalent
  const plain = el('button', { attributes: { 'data-action': 'play' } });
  assert.equal(matches(plain, '[data-action=play]'), true);
  assert.equal(matches(plain, '[data-action="play"]'), true);
  assert.equal(matches(plain, "[data-action='play']"), true);
});

test('M1257 :not(.hidden) and compound negation inside game selectors', () => {
  const card = el('div', { className: 'card' });
  const hiddenCard = el('div', { className: 'card hidden' });
  assert.equal(matches(card, '.card:not(.hidden)'), true);
  assert.equal(matches(hiddenCard, '.card:not(.hidden)'), false);
  assert.equal(matches(card, ':not(.hidden)'), true);
  assert.equal(matches(hiddenCard, ':not(.hidden)'), false);

  // :not(.a.b) fails only when BOTH classes are present
  assert.equal(matches(card, ':not(.card.hidden)'), true);
  assert.equal(matches(hiddenCard, ':not(.card.hidden)'), false);
  assert.equal(matches(el('div', { className: 'hidden' }), ':not(.card.hidden)'), true);

  // :is() positive counterpart
  assert.equal(matches(hiddenCard, '.card:is(.hidden)'), true);
  assert.equal(matches(card, '.card:is(.hidden)'), false);
});

test('M1257 .card:nth-child(2n+1) counts element siblings only', () => {
  const ul = el('ul', { className: 'cards' });
  const cards = [];
  for (let i = 0; i < 5; i++) {
    append(ul, textNode(i % 2 === 0 ? '  ' : 'between'));
    const card = el('li', { className: 'card', attributes: { 'data-idx': String(i + 1) } });
    append(ul, card);
    cards.push(card);
  }
  const flags = (selector) => cards.map((c) => matches(c, selector));
  assert.deepEqual(flags('.card:nth-child(2n+1)'), [true, false, true, false, true]);
  assert.deepEqual(flags('.card:nth-child(odd)'), [true, false, true, false, true]);
  assert.deepEqual(flags('.card:nth-child(ODD)'), [true, false, true, false, true]);
  assert.deepEqual(flags('.card:nth-child( 2n + 1 )'), [true, false, true, false, true]);
  assert.deepEqual(flags('.card:nth-child(even)'), [false, true, false, true, false]);
  assert.deepEqual(flags('.card:nth-child(3)'), [false, false, true, false, false]);
  assert.deepEqual(flags('.card:nth-child(-n+3)'), [true, true, true, false, false]);
  assert.deepEqual(flags('li.card:nth-child(2n+1)[data-idx="3"]'), [false, false, true, false, false]);
  assert.deepEqual(flags('.card:nth-child(2n+1):not(.hidden)'), [true, false, true, false, true]);
});

test('M1257 descendant/child combinators compose compounds (.a > .b .c)', () => {
  const a = el('div', { className: 'a' });
  const bDirect = el('div', { className: 'b' });
  const cDirect = el('span', { className: 'c' });
  append(a, bDirect);
  append(bDirect, cDirect);

  const mid = el('div', { className: 'mid' });
  const bNested = el('div', { className: 'b' });
  const cNested = el('span', { className: 'c' });
  append(a, mid);
  append(mid, bNested);
  append(bNested, cNested);

  assert.equal(matches(cDirect, '.a > .b .c'), true);
  assert.equal(matches(cNested, '.a > .b .c'), false);
  assert.equal(matches(cNested, '.a .b .c'), true);
  assert.equal(matches(cDirect, '.a > .c'), false);
  assert.equal(matches(cDirect, '.a .c'), true);
  assert.equal(matches(bDirect, '.a > .b'), true);
  assert.equal(matches(bNested, '.a > .b'), false);
  assert.equal(matches(cDirect, '.b > .c'), true);
  assert.equal(matches(cDirect, '.a > .mid > .b > .c'), false);

  // Sibling combinators with compounds
  const list = el('ul');
  const i1 = el('li', { className: 'card' });
  const i2 = el('li', { className: 'card' });
  const i3 = el('li', { className: 'card hidden' });
  append(list, i1); append(list, i2); append(list, i3);
  assert.equal(matches(i2, '.card + .card'), true);
  assert.equal(matches(i1, '.card + .card'), false);
  assert.equal(matches(i3, '.card + .card.hidden'), true);
  assert.equal(matches(i3, '.card ~ .hidden'), true);
  assert.equal(matches(i1, '.card ~ .card'), false);
});

test('M1257 specificity of game selectors and matched-branch reporting', () => {
  assert.deepEqual(specificityOf('.menu-btn.battle-cta[data-action="play"]'), [0, 3, 0]);
  assert.deepEqual(specificityOf('.btn-primary[data-mode="single"]'), [0, 2, 0]);
  assert.deepEqual(specificityOf('#tutorial-start'), [1, 0, 0]);
  assert.deepEqual(specificityOf('.card:nth-child(2n+1)'), [0, 2, 0]);
  assert.deepEqual(specificityOf(':not(.hidden)'), [0, 1, 0]);
  assert.deepEqual(specificityOf('[data-action]'), [0, 1, 0]);
  assert.deepEqual(specificityOf('[data-action^="pl"]'), [0, 1, 0]);

  // Lexicographic order: compound attribute beats a single class, id beats all
  assert.ok(compareSpecificity(
    specificityOf('.menu-btn.battle-cta[data-action="play"]'),
    specificityOf('.menu-btn'),
  ) > 0);
  assert.ok(compareSpecificity(
    specificityOf('#tutorial-start'),
    specificityOf('.menu-btn.battle-cta[data-action="play"].x.y.z'),
  ) > 0);
  assert.equal(
    compareSpecificity(specificityOf('.card:nth-child(odd)'), specificityOf('.card.open')),
    0,
  );

  // matchSelector reports the max specificity among MATCHED list branches
  const play = el('button', {
    className: 'menu-btn battle-cta',
    attributes: { 'data-action': 'play' },
  });
  const list = parseSelectorList('.menu-btn, .menu-btn.battle-cta[data-action="play"]');
  assert.deepEqual(matchSelector(list, play), { matched: true, specificity: [0, 3, 0] });
  const plain = el('button', {
    className: 'menu-btn',
    attributes: { 'data-action': 'play' },
  });
  assert.deepEqual(matchSelector(list, plain), { matched: true, specificity: [0, 1, 0] });
  const none = el('button', { className: 'other' });
  assert.deepEqual(matchSelector(list, none), { matched: false, specificity: [0, 0, 0] });
});

test('M1257 classList-backed nodes (no className string) match class selectors', () => {
  const shapes = [
    ['DOMTokenList-like', domTokenList(['menu-btn', 'battle-cta'])],
    ['Set', new Set(['menu-btn', 'battle-cta'])],
    ['Array', ['menu-btn', 'battle-cta']],
    ['iterable+contains only', {
      contains: (t) => ['menu-btn', 'battle-cta'].includes(t),
      [Symbol.iterator]: function* iter() { yield 'menu-btn'; yield 'battle-cta'; },
    }],
    ['length+item+contains only', {
      length: 2,
      contains: (t) => ['menu-btn', 'battle-cta'].includes(t),
      item: (i) => ['menu-btn', 'battle-cta'][i] ?? null,
    }],
  ];
  for (const [label, classList] of shapes) {
    const node = classListNode('button', classList, {
      attributes: { 'data-action': 'play' },
    });
    assert.equal(matches(node, '.menu-btn'), true, `${label}: .menu-btn`);
    assert.equal(matches(node, '.battle-cta'), true, `${label}: .battle-cta`);
    assert.equal(matches(node, '.menu-btn.battle-cta[data-action="play"]'), true, `${label}: compound`);
    assert.equal(matches(node, '.missing'), false, `${label}: .missing`);
    assert.equal(matches(node, '[class~=battle-cta]'), true, `${label}: [class~=]`);
    assert.equal(getAttribute(node, 'class'), 'menu-btn battle-cta', `${label}: getAttribute(class)`);
  }

  // Contains-only classList cannot be enumerated, but class selectors still work
  const containsOnly = classListNode('button', {
    contains: (t) => t === 'menu-btn' || t === 'battle-cta',
  }, { attributes: { 'data-action': 'play' } });
  assert.equal(matches(containsOnly, '.menu-btn.battle-cta[data-action="play"]'), true);
  assert.equal(matches(containsOnly, '.nope'), false);

  // SVG-style className object exposes baseVal
  const svgNode = {
    nodeId: seq++,
    tagName: 'DIV',
    parentNode: null,
    childNodes: [],
    className: { baseVal: 'menu-btn battle-cta' },
    attributes: { 'data-action': 'play' },
  };
  assert.equal(matches(svgNode, '.menu-btn.battle-cta[data-action="play"]'), true);
  assert.equal(matches(svgNode, '[class~=battle-cta]'), true);
  assert.equal(getAttribute(svgNode, 'class'), 'menu-btn battle-cta');

  // class given as a token array inside attributes
  const arrayClassAttr = el('button', {
    attributes: { class: ['menu-btn', 'battle-cta'], 'data-action': 'play' },
  });
  assert.equal(matches(arrayClassAttr, '.menu-btn.battle-cta[data-action="play"]'), true);
  assert.equal(matches(arrayClassAttr, '[class="menu-btn battle-cta"]'), true);

  // When className and classList disagree, the className string stays authoritative
  const disagree = {
    nodeId: seq++,
    tagName: 'DIV',
    parentNode: null,
    childNodes: [],
    className: 'a b',
    attributes: {},
    classList: { contains: (t) => t === 'z', forEach: (cb) => cb('z') },
  };
  assert.equal(matches(disagree, '.a'), true);
  assert.equal(matches(disagree, '.z'), false);
  assert.equal(matches(disagree, '[class~=a]'), true);
  assert.equal(matches(disagree, '[class~=z]'), false);
});

test('M1257 parentElement-only trees resolve combinators and nth-child', () => {
  function parentOnly(tagName, className) {
    return {
      nodeId: seq++,
      tagName: String(tagName).toUpperCase(),
      parentElement: null,
      childNodes: [],
      className: className || '',
      attributes: {},
    };
  }
  function link(parent, child) {
    child.parentElement = parent;
    parent.childNodes.push(child);
    return child;
  }

  const a = parentOnly('div', 'a');
  const b = link(a, parentOnly('div', 'b'));
  const c = link(b, parentOnly('span', 'c'));
  assert.equal(matches(c, '.a > .b .c'), true);
  assert.equal(matches(c, '.a .c'), true);
  assert.equal(matches(b, '.a > .b'), true);

  const ul = parentOnly('ul', 'list');
  const l1 = link(ul, parentOnly('li', 'card'));
  const l2 = link(ul, parentOnly('li', 'card'));
  const l3 = link(ul, parentOnly('li', 'card hidden'));
  assert.equal(matches(l1, 'li:first-child'), true);
  assert.equal(matches(l2, 'li:nth-child(2)'), true);
  assert.equal(matches(l2, '.card:nth-child(2n+1)'), false);
  assert.equal(matches(l3, 'li:last-child'), true);
  assert.equal(matches(l2, '.card + .card'), true);
  assert.equal(matches(l3, '.card + .card.hidden'), true);
  assert.equal(matches(l3, '.card ~ .hidden'), true);
});

test('M1257 attribute container shapes: array, NamedNodeMap-like, Map, getAttribute', () => {
  // attributes as an array of {name, value}
  const arrayAttrs = el('button', {
    className: 'menu-btn battle-cta',
    attributes: [{ name: 'data-action', value: 'play' }, { name: 'data-mode', value: 'single' }],
  });
  assert.equal(matches(arrayAttrs, '.menu-btn.battle-cta[data-action="play"]'), true);
  assert.equal(matches(arrayAttrs, '[data-mode="single"]'), true);
  assert.equal(matches(arrayAttrs, '[data-mode="coop"]'), false);
  assert.equal(getAttribute(arrayAttrs, 'data-action'), 'play');

  // NamedNodeMap-like: length + item(i), no getNamedItem, no index access
  const namedAttrs = {
    length: 1,
    item: (i) => (i === 0 ? { name: 'data-action', value: 'play' } : null),
  };
  const namedNode = {
    nodeId: seq++,
    tagName: 'BUTTON',
    parentNode: null,
    childNodes: [],
    className: 'menu-btn',
    attributes: namedAttrs,
  };
  assert.equal(matches(namedNode, '.menu-btn[data-action="play"]'), true);
  assert.equal(getAttribute(namedNode, 'data-action'), 'play');

  // Map attributes (already supported; pinned for the game compound)
  const mapNode = el('button', {
    className: 'menu-btn battle-cta',
    attributes: new Map([['data-action', 'play']]),
  });
  assert.equal(matches(mapNode, '.menu-btn.battle-cta[data-action="play"]'), true);

  // getAttribute()-only node
  const gaNode = {
    nodeId: seq++,
    tagName: 'BUTTON',
    parentNode: null,
    childNodes: [],
    className: 'menu-btn battle-cta',
    getAttribute: (name) => (name === 'data-action' ? 'play' : null),
  };
  assert.equal(matches(gaNode, '.menu-btn.battle-cta[data-action="play"]'), true);
  assert.equal(matches(gaNode, '[data-action]'), true);
});

test('M1257 ADR-037: hostile node getters and malformed selectors throw typed errors (no silent false fallback)', () => {
  const classNameBoom = new Error('className boom');
  const evilClassName = el('div', { attributes: { 'data-x': '1' } });
  Object.defineProperty(evilClassName, 'className', {
    get() { throw classNameBoom; },
  });
  assert.throws(
    () => matches(evilClassName, '.a'),
    (err) => err instanceof SelectorError && err.code === 'SELECTOR_HOST_FAULT' && err.cause === classNameBoom,
  );
  assert.equal(matches(evilClassName, '[data-x="1"]'), true);

  const classListBoom = new Error('classList boom');
  const evilClassList = el('div', { className: '', attributes: {} });
  Object.defineProperty(evilClassList, 'classList', {
    get() { throw classListBoom; },
  });
  assert.throws(
    () => matches(evilClassList, '.x'),
    (err) => err instanceof SelectorError && err.code === 'SELECTOR_HOST_FAULT' && err.cause === classListBoom,
  );

  const node = el('button', {
    className: 'menu-btn',
    attributes: { 'data-action': 'play' },
  });
  assert.throws(() => matches(node, '.menu-btn[data-action='), SelectorError);
  assert.throws(() => specificityOf('.menu-btn[data-action='), SelectorError);
  assert.throws(() => matches(node, '.menu-btn[data-action="play"'), SelectorError);
});
