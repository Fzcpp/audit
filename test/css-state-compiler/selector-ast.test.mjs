import test from 'node:test';
import assert from 'node:assert/strict';

import {
  parseSelector,
  parseAnPlusB,
  SelectorSyntaxError,
  SelectorUnsupportedError,
} from '../../tools/css-state-compiler/selector-ast.mjs';

test('简单与后代复合选择器 .card.is-selected .icon 解析正确', () => {
  const ast = parseSelector('.card.is-selected .icon');
  assert.deepEqual(ast, {
    selectors: [[
      { tag: null, id: null, classes: ['card', 'is-selected'], attributes: [], pseudoClasses: [], pseudoElements: [] },
      ' ',
      { tag: null, id: null, classes: ['icon'], attributes: [], pseudoClasses: [], pseudoElements: [] },
    ]],
  });
});

test('子组合器与相邻兄弟组合器 .list > li + li 解析正确', () => {
  const ast = parseSelector('.list > li + li');
  assert.equal(ast.selectors.length, 1);
  const chain = ast.selectors[0];
  assert.equal(chain.length, 5);
  assert.equal(chain[0].classes[0], 'list');
  assert.equal(chain[1], '>');
  assert.equal(chain[2].tag, 'li');
  assert.equal(chain[3], '+');
  assert.equal(chain[4].tag, 'li');
});

test('支持全部四种组合符 空格 / > / + / ~ 及两侧空白归一', () => {
  const ast = parseSelector('div.card  >  span.a + span.b ~ em');
  assert.deepEqual(
    ast.selectors[0].filter((_, i) => i % 2 === 1),
    ['>', '+', '~'],
  );
  assert.equal(ast.selectors[0][0].tag, 'div');
  assert.equal(ast.selectors[0][2].tag, 'span');
  assert.equal(ast.selectors[0][6].tag, 'em');
});

test('逗号选择器组、:not(:is(...)) 嵌套与 :nth-child(2n+1) 内部逗号/加号不误切分', () => {
  const text = ':not(:is(.card, .pill, [data-x="a,b"])) > li:nth-child(2n+1), .a:nth-child(2n + 1), .b:not(.x, .y)';
  const ast = parseSelector(text);
  assert.equal(ast.selectors.length, 3);

  const firstChain = ast.selectors[0];
  assert.equal(firstChain[1], '>');
  const firstComp = firstChain[0];
  assert.deepEqual(firstComp.pseudoClasses[0], { name: 'not', arg: ':is(.card, .pill, [data-x="a,b"])' });
  assert.equal(firstComp.pseudoClasses[0].selectors.length, 1);
  assert.equal(firstComp.pseudoClasses[0].selectors[0][0].pseudoClasses[0].selectors.length, 3);
  assert.deepEqual(firstChain[2].pseudoClasses, [{ name: 'nth-child', arg: '2n+1' }]);

  assert.deepEqual(ast.selectors[1][0].pseudoClasses, [{ name: 'nth-child', arg: '2n + 1' }]);
  assert.deepEqual(ast.selectors[2][0].pseudoClasses, [{ name: 'not', arg: '.x, .y' }]);
});

test('属性选择器值含引号与 > , ] ~ 等特殊字符不被误切分', () => {
  const text = '[title="a>b,c"] > a[href^="https://x.test/a,b"] .k[data-label=\'x>y,z\'][data-x~="a,b"]';
  const ast = parseSelector(text);
  assert.equal(ast.selectors.length, 1);
  const chain = ast.selectors[0];
  assert.equal(chain[0].attributes[0].name, 'title');
  assert.equal(chain[0].attributes[0].op, '=');
  assert.equal(chain[0].attributes[0].value, 'a>b,c');
  assert.equal(chain[1], '>');
  assert.equal(chain[2].tag, 'a');
  assert.equal(chain[2].attributes[0].value, 'https://x.test/a,b');
  assert.deepEqual(chain[4].classes, ['k']);
  assert.deepEqual(chain[4].attributes.map((a) => a.value), ['x>y,z', 'a,b']);
  assert.equal(chain[4].attributes[1].op, '~=');
});

test('属性选择器全操作符与存在性选择器覆盖 = ~= |= ^= $= *= != !~', () => {
  const ast = parseSelector('[hidden], [a=b], [a~="b"], [a|="en"], [a^="x"], [a$="y"], [a*="z"], [a!="b"], [a!~"b"]');
  assert.equal(ast.selectors.length, 9);
  const expectedOps = [null, '=', '~=', '|=', '^=', '$=', '*=', '!=', '!~'];
  ast.selectors.forEach((chain, idx) => {
    assert.equal(chain[0].attributes[0].op, expectedOps[idx]);
  });
});

test('id、tag、通配 *、多个 class 与多个属性顺序保留，空 tag 为 null', () => {
  const ast = parseSelector('div#main.card.a[data-rarity="epic"][hidden]');
  const comp = ast.selectors[0][0];
  assert.equal(comp.tag, 'div');
  assert.equal(comp.id, 'main');
  assert.deepEqual(comp.classes, ['card', 'a']);
  assert.deepEqual(comp.attributes.map((a) => a.name), ['data-rarity', 'hidden']);
  assert.equal(parseSelector('*').selectors[0][0].tag, '*');
  assert.equal(parseSelector('.x').selectors[0][0].tag, null);
});

test('伪元素 ::before / ::after 与单冒号 legacy :before / :after 进入 pseudoElements', () => {
  const ast = parseSelector('.card::before, .x:after, p::first-line');
  assert.deepEqual(ast.selectors[0][0].pseudoElements, ['before']);
  assert.deepEqual(ast.selectors[0][0].pseudoClasses, []);
  assert.deepEqual(ast.selectors[1][0].pseudoElements, ['after']);
  assert.deepEqual(ast.selectors[2][0].pseudoElements, ['first-line']);
});

test('CSS 标识符转义与属性转义反斜杠正确解码', () => {
  const ast = parseSelector('.foo\\+bar [data-x="a\\"b\\\\c"]');
  assert.deepEqual(ast.selectors[0][0].classes, ['foo+bar']);
  assert.equal(ast.selectors[0][2].attributes[0].value, 'a"b\\c');
});

test(':is() / :where() / :not() 支持复杂选择器参数与嵌套', () => {
  const ast = parseSelector(':is(.a > .b, .c):not(.d, [hidden]):where(.e)');
  const pcs = ast.selectors[0][0].pseudoClasses;
  assert.deepEqual(pcs.map((p) => p.name), ['is', 'not', 'where']);
  assert.equal(pcs[0].selectors.length, 2);
  assert.equal(pcs[0].selectors[0][1], '>');
  assert.equal(pcs[1].selectors.length, 2);
});

test('不支持的选择器抛带 unsupported: true 的错误（:has、:nth-of-type、未知函数伪类等）', () => {
  const cases = [
    'li:has(> .child)',
    '.card:has(.badge.is-new)',
    'li:nth-child(2n of .item)',
    'li:nth-of-type(2)',
    'input:lang(zh)',
    'div:nth-child(2n of .item)',
  ];
  for (const text of cases) {
    let caught = null;
    try {
      parseSelector(text);
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, `预期 ${text} 抛错`);
    assert.equal(caught.unsupported, true, `${text} 应标 unsupported=true`);
    assert.equal(caught.syntax, false);
    assert.ok(caught instanceof SelectorUnsupportedError);
  }

  assert.throws(() => parseSelector('li:nth-child(2n of .item)'), (err) => err.unsupported === true);
});

test('语法错误抛 SelectorSyntaxError（syntax=true，unsupported=false），不静默错配', () => {
  const bad = ['', '   ', '.', '#', ':', 'div >', '> .a', '.a > > .b', '[unclosed', '[a=]', '"abc', '.a,, .b', ',.a', 'li:nth-child(foo)'];
  for (const text of bad) {
    assert.throws(
      () => parseSelector(text),
      (err) => err instanceof SelectorSyntaxError && err.syntax === true && err.unsupported === false,
      `预期语法错误: ${JSON.stringify(text)}`,
    );
  }
});

test('parseAnPlusB 支持 odd/even/an+b/-n+b/纯整数', () => {
  assert.deepEqual(parseAnPlusB('odd'), { a: 2, b: 1 });
  assert.deepEqual(parseAnPlusB('even'), { a: 2, b: 0 });
  assert.deepEqual(parseAnPlusB('2n+1'), { a: 2, b: 1 });
  assert.deepEqual(parseAnPlusB('-n+3'), { a: -1, b: 3 });
  assert.deepEqual(parseAnPlusB('+3n-2'), { a: 3, b: -2 });
  assert.deepEqual(parseAnPlusB('4'), { a: 0, b: 4 });
  assert.throws(() => parseAnPlusB('foo'), (err) => err.syntax === true);
});

test('CRLF 换行在解析前归一为 LF', () => {
  const ast = parseSelector('.a,\r\n.b\r\n > .c');
  assert.equal(ast.selectors.length, 2);
  assert.equal(ast.selectors[1].length, 3);
  assert.equal(ast.selectors[1][1], '>');
});
