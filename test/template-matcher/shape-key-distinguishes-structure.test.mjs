import test from 'node:test';
import assert from 'node:assert/strict';

import {
  computeBaseShapeKeys,
  computeShapeKeys,
  normalizeClasses,
  parseShapeSignature,
  shapeKeysFromSignature,
  tagShapeKey,
  componentShapeKey,
} from '../../src/template-matcher/shape-key.mjs';

function assertBothDiffer(a, b, label) {
  const A = computeShapeKeys(a);
  const B = computeShapeKeys(b);
  assert.notEqual(A.tagShapeKey, B.tagShapeKey, `${label}: tagShapeKey must differ`);
  assert.notEqual(A.componentShapeKey, B.componentShapeKey, `${label}: componentShapeKey must differ`);
  assert.notEqual(A.tagShapeSignature, B.tagShapeSignature, `${label}: tagShapeSignature must differ`);
  assert.notEqual(A.componentShapeSignature, B.componentShapeSignature, `${label}: componentShapeSignature must differ`);
  return { A, B };
}

function assertBothSame(a, b, label) {
  const A = computeShapeKeys(a);
  const B = computeShapeKeys(b);
  assert.equal(A.tagShapeKey, B.tagShapeKey, `${label}: tagShapeKey must match`);
  assert.equal(A.componentShapeKey, B.componentShapeKey, `${label}: componentShapeKey must match`);
  assert.equal(A.tagShapeSignature, B.tagShapeSignature, `${label}: tagShapeSignature must match`);
  assert.equal(A.componentShapeSignature, B.componentShapeSignature, `${label}: componentShapeSignature must match`);
  return { A, B };
}

test('节点 tag 不同时 tagShapeKey 与 componentShapeKey 都必须不同', () => {
  assertBothDiffer('<div></div>', '<span></span>', 'div vs span');
  assertBothDiffer('<div></div>', '<section></section>', 'div vs section');
  assertBothDiffer(
    '<div><span></span></div>',
    '<div><b></b></div>',
    'nested tag differs',
  );
  assertBothDiffer(
    { tag: 'div', children: [{ tag: 'button' }] },
    { tag: 'div', children: [{ tag: 'a' }] },
    'descriptor child tag differs',
  );
  // Tag case is not structural: HTML tags are case-insensitive.
  assertBothSame('<DIV></DIV>', '<div></div>', 'tag case');
});

test('子节点数量不同必须产生不同 key', () => {
  assertBothDiffer(
    '<div><span></span></div>',
    '<div><span></span><span></span></div>',
    'one child vs two children',
  );
  assertBothDiffer('<ul></ul>', '<ul><li></li></ul>', 'empty vs one li');
  assertBothDiffer('<div></div>', '<div><br></div>', 'void child present vs absent');
  assertBothDiffer('<div></div><span></span>', '<div></div>', 'top-level count differs');
});

test('子节点顺序与嵌套深度不同必须产生不同 key', () => {
  assertBothDiffer(
    '<div><span></span><b></b></div>',
    '<div><b></b><span></span></div>',
    'child order',
  );
  assertBothDiffer(
    '<div></div><span></span>',
    '<span></span><div></div>',
    'top-level order',
  );
  assertBothDiffer(
    '<div><span></span></div>',
    '<div><span><span></span></span></div>',
    'nesting depth',
  );
  assertBothDiffer(
    '<div><span><b></b></span></div>',
    '<div><span></span><b></b></div>',
    'grouping differs',
  );
});

test('纯文本字符串变化必须保持同一 shape key（模板复用的核心契约）', () => {
  assertBothSame('<p>hello</p>', '<p>world, quite different text!!</p>', 'text string changes');
  assertBothSame('<p></p>', '<p>hi</p>', 'text presence vs absence');
  assertBothSame('<div><span>3</span></div>', '<div><span>骑士</span></div>', 'nested text changes');
  assertBothSame(
    { tag: 'p', children: [{ tag: '#text', text: 'hi' }] },
    '<p>bye</p>',
    'descriptor #text vs HTML text',
  );
  const a = computeShapeKeys('<p>hello</p>');
  const b = computeShapeKeys('<p>completely different</p>');
  assert.equal(a.elementCount, b.elementCount);
  assert.equal(a.elementCount, 1);
});

test('静态 class 不同时 componentShapeKey 必须不同（tagShapeKey 按设计只看 tag）', () => {
  const { A, B } = assertBothSame('<div class="card"></div>', '<div class="card"></div>', 'sanity');
  assert.equal(A.tagShapeKey, B.tagShapeKey);
  const a = computeShapeKeys('<div class="card"></div>');
  const b = computeShapeKeys('<div class="panel"></div>');
  assert.equal(a.tagShapeKey, b.tagShapeKey, 'tagShapeKey intentionally ignores classes');
  assert.notEqual(a.componentShapeKey, b.componentShapeKey, 'componentShapeKey must distinguish static classes');
  assert.notEqual(a.componentShapeSignature, b.componentShapeSignature);

  const nestedA = computeShapeKeys('<div><span class="cost"></span></div>');
  const nestedB = computeShapeKeys('<div><span class="name"></span></div>');
  assert.equal(nestedA.tagShapeKey, nestedB.tagShapeKey);
  assert.notEqual(nestedA.componentShapeKey, nestedB.componentShapeKey);

  // Class order / duplicates are not structural.
  assertBothSame('<div class="a b"></div>', '<div class="b a b a"></div>', 'class order and duplicates');
});

test('strict key 区分状态类，base key 按设计折叠状态类', () => {
  const withState = computeShapeKeys('<span class="rarity is-selected">x</span>');
  const withoutState = computeShapeKeys('<span class="rarity">y</span>');
  assert.notEqual(withState.componentShapeKey, withoutState.componentShapeKey, 'strict key keeps state classes');
  const base = computeBaseShapeKeys('<span class="rarity is-selected">x</span>');
  assert.equal(base.componentShapeKey, withoutState.componentShapeKey, 'base key strips state classes');
  assert.equal(base.componentShapeSignature, 'root(span.rarity())');
});

test('模块按设计排除的字段保持同 key：style/id/type/colspan/hidden 等非 class 属性', () => {
  // The documented contract (tools/m0 analyze note) is tag hierarchy + static
  // classes only. Inline style, ids and other attributes are separate slots
  // (StyleSlot/AttrSlot in skeleton records), not part of the shape key.
  assertBothSame('<div style="display:none"></div>', '<div style="display:block"></div>', 'inline style differs');
  assertBothSame('<div id="a"></div>', '<div id="b"></div>', 'id differs');
  assertBothSame('<input type="text">', '<input type="checkbox">', 'input type differs');
  assertBothSame('<td colspan="1"></td>', '<td colspan="2"></td>', 'colspan differs');
  assertBothSame('<div></div>', '<div hidden></div>', 'hidden attribute differs');
});

test('含签名分隔符的 class/tag token 不得与多 class/嵌套结构碰撞', () => {
  // Regression: class "a.b" used to serialize identically to classes a + b.
  const dotClass = computeShapeKeys('<div class="a.b"></div>');
  const twoClasses = computeShapeKeys('<div class="a b"></div>');
  assert.notEqual(dotClass.componentShapeKey, twoClasses.componentShapeKey, 'a.b token vs a+b classes');
  assert.equal(dotClass.componentShapeSignature, 'root(div.a\\.b())');
  assert.equal(twoClasses.componentShapeSignature, 'root(div.a.b())');

  const parenClass = computeShapeKeys('<div class="x("></div>');
  const plainClass = computeShapeKeys('<div class="x"></div>');
  assert.notEqual(parenClass.componentShapeKey, plainClass.componentShapeKey, 'x( token vs x class');

  const commaClass = computeShapeKeys('<div class="a,b"></div>');
  assert.notEqual(commaClass.componentShapeKey, plainClass.componentShapeKey, 'a,b token vs x class');
  assert.notEqual(commaClass.componentShapeKey, twoClasses.componentShapeKey, 'a,b token vs a+b classes');

  const dottedTag = computeShapeKeys({ tag: 'div.a' });
  const classedDiv = computeShapeKeys('<div class="a"></div>');
  assert.notEqual(dottedTag.componentShapeKey, classedDiv.componentShapeKey, 'tag "div.a" vs div.a class');
  assert.notEqual(dottedTag.tagShapeKey, classedDiv.tagShapeKey, 'tagShapeKey must also differ');

  const commaTag = computeShapeKeys({ tag: 'a,b' });
  const plainTag = computeShapeKeys({ tag: 'a' });
  assert.notEqual(commaTag.tagShapeKey, plainTag.tagShapeKey, 'tag "a,b" vs tag "a"');

  // Backslash in a token must not alias the escaped-dot form.
  const backslashClass = computeShapeKeys('<div class="a\\b"></div>');
  assert.notEqual(backslashClass.componentShapeKey, dotClass.componentShapeKey, 'a\\b token vs a.b token');
});

test('签名转义可往返：parseShapeSignature 恢复原始 token 且 shapeKeysFromSignature 同键', () => {
  const cases = [
    ['a.b', 'div'],
    ['x(', 'div'],
    ['a,b', 'div'],
    ['a\\b', 'div'],
  ];
  for (const [token] of cases) {
    const keys = computeShapeKeys(`<div class="${token}"></div>`);
    const parsed = parseShapeSignature(keys.componentShapeSignature);
    assert.deepEqual(parsed.children[0].classes, [token], `round-trip classes for ${token}`);
    const rekeyed = shapeKeysFromSignature(keys.componentShapeSignature);
    assert.equal(rekeyed.componentShapeKey, keys.componentShapeKey, `rekeyed component key for ${token}`);
    assert.equal(rekeyed.componentShapeSignature, keys.componentShapeSignature);
  }
  const dottedTagKeys = computeShapeKeys({ tag: 'div.a' });
  const parsedTag = parseShapeSignature(dottedTagKeys.tagShapeSignature);
  assert.equal(parsedTag.children[0].tag, 'div.a');
  assert.equal(shapeKeysFromSignature(dottedTagKeys.tagShapeSignature).tagShapeKey, dottedTagKeys.tagShapeKey);

  // Plain signatures (no escapes) keep their historical form and round-trip.
  const plain = computeShapeKeys('<div class="card"><span></span></div>');
  assert.equal(plain.componentShapeSignature, 'root(div.card(span()))');
  assert.equal(shapeKeysFromSignature(plain.componentShapeSignature).componentShapeKey, plain.componentShapeKey);
  assert.deepEqual(parseShapeSignature('root(div.card(span()))'), {
    tag: 'root',
    classes: [],
    children: [{ tag: 'div', classes: ['card'], children: [{ tag: 'span', classes: [], children: [] }] }],
  });
});

test('描述符 children 为单对象/字符串时不得静默丢弃子结构', () => {
  assertBothDiffer(
    { tag: 'div', children: { tag: 'span' } },
    { tag: 'div' },
    'single-object child dropped',
  );
  assertBothSame(
    { tag: 'div', children: { tag: 'span' } },
    '<div><span></span></div>',
    'single-object child equals array form',
  );
  assertBothSame(
    { tag: 'div', children: 'span' },
    { tag: 'div', children: [{ tag: 'span' }] },
    'string child equals array form',
  );
  assertBothSame(
    { tag: 'div', children: ['span'] },
    '<div><span></span></div>',
    'string entry in children array',
  );
});

test('描述符重复 class 属性（数组 attrs）不得只取第一个（与 HTML 同口径）', () => {
  const desc = {
    tag: 'div',
    attrs: [
      { name: 'class', nameLower: 'class', value: 'a', hasValue: true },
      { name: 'class', nameLower: 'class', value: 'b', hasValue: true },
    ],
  };
  const html = '<div class="a" class="b"></div>';
  assertBothSame(desc, html, 'duplicate class attrs');
  assert.equal(computeShapeKeys(desc).componentShapeSignature, 'root(div.a.b())');

  // Attr entries without nameLower also count when name is CLASS (any case).
  const noLower = {
    tag: 'div',
    attrs: [{ name: 'CLASS', value: 'x y', hasValue: true }],
  };
  assertBothSame(noLower, '<div class="y x"></div>', 'attrs entry without nameLower');
});

test('描述符 rawTagSignature/rawComponentSignature 不得静默丢弃', () => {
  assertBothDiffer(
    { tag: 'div', rawTagSignature: 'div(span())' },
    { tag: 'div' },
    'rawTagSignature with child vs bare tag',
  );
  assertBothDiffer(
    { tag: 'div', rawTagSignature: 'div(span())' },
    { tag: 'div', rawTagSignature: 'div(b())' },
    'rawTagSignature span vs b',
  );
  assertBothSame(
    { tag: 'div', rawTagSignature: 'div(span())' },
    '<div><span></span></div>',
    'rawTagSignature matches equivalent HTML',
  );
  assertBothSame(
    { tag: 'div', rawComponentSignature: 'div.card(span())' },
    '<div class="card"><span></span></div>',
    'rawComponentSignature matches equivalent HTML',
  );
  const rawCard = computeShapeKeys({ tag: 'div', rawComponentSignature: 'div.card()' });
  const rawPanel = computeShapeKeys({ tag: 'div', rawComponentSignature: 'div.panel()' });
  assert.equal(rawCard.tagShapeKey, rawPanel.tagShapeKey, 'tagShapeKey ignores classes by design');
  assert.notEqual(rawCard.componentShapeKey, rawPanel.componentShapeKey, 'rawComponentSignature class differs');
  // Explicit children still win shape-wise; the raw signature must not erase them.
  const withChildren = computeShapeKeys({
    tag: 'div',
    children: [{ tag: 'span' }],
    rawTagSignature: 'div(span(),b())',
  });
  assert.equal(withChildren.tagShapeSignature, 'root(div(span(),b()))');
  assert.equal(withChildren.elementCount, 3);
});

test('childSummary 字符串与等价 HTML 描述符同键，大小写/空白不敏感', () => {
  assertBothSame(
    { tag: 'div', childSummary: 'span(),b()' },
    '<div><span></span><b></b></div>',
    'childSummary vs HTML',
  );
  const { A } = assertBothSame(
    { tag: 'div', childSummary: 'span(),b()' },
    { tag: 'div', childSummary: 'SPAN( ), b()' },
    'childSummary case/spacing',
  );
  assert.equal(A.elementCount, 3, 'parsed childSummary counts real elements');
  assertBothDiffer(
    { tag: 'div', childSummary: 'span(),b()' },
    { tag: 'div', childSummary: 'span()' },
    'childSummary count differs',
  );
  const summClassed = computeShapeKeys({ tag: 'div', childSummary: 'span.card()' });
  const summPlain = computeShapeKeys({ tag: 'div', childSummary: 'span()' });
  assert.equal(summClassed.tagShapeKey, summPlain.tagShapeKey, 'tagShapeKey ignores classes by design');
  assert.notEqual(summClassed.componentShapeKey, summPlain.componentShapeKey, 'childSummary class differs (component key)');
  // Unparseable summaries stay distinguishable instead of collapsing to bare tag.
  assertBothDiffer(
    { tag: 'div', childSummary: '(((' },
    { tag: 'div' },
    'unparseable childSummary vs bare tag',
  );
  assertBothDiffer(
    { tag: 'div', childSummary: '(((' },
    { tag: 'div', childSummary: ')))' },
    'different unparseable childSummary values',
  );
});

test('松签名解析器读懂转义签名：raw*/childSummary 的 escaped token 与等价 HTML 同键', () => {
  const dotClassHtml = computeShapeKeys('<div class="a.b"></div>');
  assert.equal(dotClassHtml.componentShapeSignature, 'root(div.a\\.b())');

  // Descriptor carrying the emitted root-prefixed signature must re-key identically
  // (pre-fix it produced root(div(root(div.a\\.b()))) double-escaped garbage).
  assertBothSame(
    { tag: 'div', rawComponentSignature: dotClassHtml.componentShapeSignature },
    '<div class="a.b"></div>',
    'rawComponentSignature = emitted root-prefixed signature',
  );
  // A tag signature carries no classes by design, so its descendant node yields a
  // classless component key; the tag structure itself (incl. the root prefix) must
  // still unwrap to the same node rather than nest a literal root element.
  const rawTagKeys = computeShapeKeys({ tag: 'div', rawTagSignature: dotClassHtml.tagShapeSignature });
  const htmlTagKeys = computeShapeKeys('<div class="a.b"></div>');
  assert.equal(rawTagKeys.tagShapeKey, htmlTagKeys.tagShapeKey, 'rawTagSignature root prefix unwrapped');
  assert.equal(rawTagKeys.componentShapeSignature, 'root(div())', 'tag signature carries no classes by design');
  assertBothSame(
    { tag: 'div', rawTagSignature: 'root(div(span()))' },
    '<div><span></span></div>',
    'rawTagSignature = emitted root-prefixed structure',
  );
  // Bare (wrapper-free) escaped signature reads the same way.
  assertBothSame(
    { tag: 'div', rawComponentSignature: 'div.a\\.b()' },
    '<div class="a.b"></div>',
    'rawComponentSignature bare escaped token',
  );
  assert.equal(
    computeShapeKeys({ tag: 'div', rawComponentSignature: 'div.a\\.b()' }).elementCount,
    1,
  );

  // childSummary with an escaped class token matches the equivalent HTML.
  assertBothSame(
    { tag: 'div', childSummary: 'span.a\\.b(),b()' },
    '<div><span class="a.b"></span><b></b></div>',
    'childSummary escaped class token',
  );
  assertBothSame(
    { tag: 'div', childSummary: 'span.x\\(y()' },
    '<div><span class="x(y"></span></div>',
    'childSummary escaped paren token',
  );

  // Legacy unescaped input (skeleton-style div.a.b) cannot be told apart from
  // classes a+b; it must still re-key stably to the two-class form rather than
  // double-escape, and must NOT collide with the single a.b token.
  const legacy = computeShapeKeys({ tag: 'div', rawComponentSignature: 'root(div.a.b())' });
  const twoClassHtml = computeShapeKeys('<div class="a b"></div>');
  assert.equal(legacy.componentShapeKey, twoClassHtml.componentShapeKey, 'legacy unescaped reads as classes a+b');
  assert.notEqual(legacy.componentShapeKey, dotClassHtml.componentShapeKey, 'legacy unescaped must not alias the a.b token');
});

test('childTagNames 对象条目与 childClasses 对齐与 HTML 同键', () => {
  assertBothSame(
    { tag: 'div', childTagNames: [{ tag: 'span', classes: ['x'] }, { tag: 'b' }] },
    '<div><span class="x"></span><b></b></div>',
    'childTagNames object entries',
  );
  assertBothSame(
    { tag: 'div', childTagNames: ['span', 'b'], childClasses: ['x', 'y'] },
    '<div><span class="x"></span><b class="y"></b></div>',
    'childClasses alignment',
  );
  assertBothDiffer(
    { tag: 'div', childTagNames: ['span'] },
    { tag: 'div', childTagNames: ['span', 'span'] },
    'childTagNames count differs',
  );
});

test('key 计算跨调用确定性、与描述符对象键序无关', () => {
  const html = '<div class="b a"><span class="y x"></span></div>';
  const first = computeShapeKeys(html);
  for (let i = 0; i < 5; i += 1) {
    assert.deepEqual(computeShapeKeys(html), first, `repeat call ${i}`);
  }
  assert.equal(tagShapeKey(html), first.tagShapeKey);
  assert.equal(componentShapeKey(html), first.componentShapeKey);

  const orderA = { tag: 'div', attrs: { class: 'b a', id: '1' }, children: [{ tag: 'span' }] };
  const orderB = { children: [{ tag: 'span' }], attrs: { id: '1', class: 'a b' }, tag: 'div' };
  assertBothSame(orderA, orderB, 'descriptor key order');
  assert.equal(computeShapeKeys(orderA).componentShapeSignature, 'root(div.a.b(span()))');

  // Set / array class inputs normalize to the same sorted token set.
  assert.deepEqual(normalizeClasses(new Set(['b', 'a', 'b'])), ['a', 'b']);
  assertBothSame(
    { tag: 'div', classes: new Set(['b', 'a']) },
    '<div class="a b"></div>',
    'Set classes vs HTML',
  );
});

test('解析后的签名树可重建 HTML 且 key 不变（签名往返）', () => {
  const samples = [
    '<div class="card"><span></span><b></b></div>',
    '<ul><li></li><li></li></ul>',
    '<div class="a.b"></div>',
  ];
  for (const html of samples) {
    const keys = computeShapeKeys(html);
    const tree = parseShapeSignature(keys.componentShapeSignature);
    assert.equal(tree.tag, 'root');
    const rekeyed = shapeKeysFromSignature(keys.componentShapeSignature);
    assert.equal(rekeyed.componentShapeKey, keys.componentShapeKey, html);
    assert.equal(rekeyed.tagShapeKey, keys.tagShapeKey, html);
    assert.equal(rekeyed.elementCount, keys.elementCount, html);
  }
});
