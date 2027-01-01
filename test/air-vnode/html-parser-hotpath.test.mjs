/**
 * HOT18 热路径回归测试：parseStartTag / 结束标签 / rawtext 查找的字符码判定
 * 必须与原先逐字符 `/\s/`、`TAG_NAME_CHAR_RE`、`/[A-Za-z]/` 正则语义逐码元等价；
 * 重复属性判定改为显式循环后保持「首者胜」。同时锁定多次解析与返回值篡改互不污染。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';

function esc(cp) {
  return String.fromCharCode(cp);
}

// ECMAScript WhiteSpace + LineTerminator（/\s/ 的完整码元集合）。
const WS_CODEPOINTS = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20,
  0xa0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a,
  0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
];
// 易误判的非空白控制/分隔码元：不得被当作空白。
const NON_WS_CONTROLS = [0x1c, 0x1d, 0x1e, 0x1f, 0x85, 0x180e, 0x200b, 0x2060];

function snapshot(node) {
  if (node.nodeType === 3) return `#text(${node.data})`;
  if (node.nodeType === 8) return `#comment(${node.data})`;
  const attrs = [];
  if (typeof node.getAttribute === 'function' && node.attributes) {
    for (const [name, v] of node.attributes) attrs.push(`${name}=${JSON.stringify(v)}`);
  }
  const kids = [...node.childNodes].map(snapshot).join(',');
  return `${node.nodeName}[${attrs.join(';')}](${kids})`;
}

test('HOT18 whitespace oracle: 字符码判定与 /\\s/ 对属性分隔逐码元等价', () => {
  for (const cp of WS_CODEPOINTS) {
    const c = esc(cp);
    assert.equal(/\s/.test(c), true, `oracle sanity U+${cp.toString(16)}`);
    const frag = parseHtmlFragment(`<div${c}id="a">t`);
    const div = frag.firstChild;
    assert.equal(div.nodeName, 'DIV');
    assert.equal(div.getAttribute('id'), 'a', `ws separator U+${cp.toString(16)}`);
  }
  for (const cp of NON_WS_CONTROLS) {
    const c = esc(cp);
    assert.equal(/\s/.test(c), false, `oracle sanity U+${cp.toString(16)}`);
    const frag = parseHtmlFragment(`<div${c}id="a">t`);
    const div = frag.firstChild;
    assert.equal(div.nodeName, 'DIV');
    assert.equal(div.getAttribute('id'), null, `non-ws glued to attr name U+${cp.toString(16)}`);
  }
});

test('HOT18 whitespace oracle: 无引号值终止符与 /\\s/ 等价', () => {
  for (const cp of WS_CODEPOINTS) {
    const c = esc(cp);
    const frag = parseHtmlFragment(`<div x=1${c}y=2>t`);
    const div = frag.firstChild;
    assert.equal(div.getAttribute('x'), '1', `ws stops unquoted value U+${cp.toString(16)}`);
    assert.equal(div.getAttribute('y'), '2', `next attr after ws U+${cp.toString(16)}`);
  }
  for (const cp of NON_WS_CONTROLS) {
    const c = esc(cp);
    const frag = parseHtmlFragment(`<div x=1${c}y=2>t`);
    const div = frag.firstChild;
    assert.equal(div.getAttribute('x'), `1${c}y=2`, `non-ws stays in value U+${cp.toString(16)}`);
    assert.equal(div.getAttribute('y'), null);
  }
});

test('HOT18 whitespace oracle: 引号属性前空白与结束标签 </ 后空白', () => {
  for (const cp of [...WS_CODEPOINTS, ...NON_WS_CONTROLS]) {
    const c = esc(cp);
    const isWs = /\s/.test(c);
    const frag = parseHtmlFragment(`<div id${c}= "a">t</div>`);
    const div = frag.firstChild;
    // ws: id="a"；非 ws: 属性名为 id<ctl> 且值缺失/无 id。
    if (isWs) assert.equal(div.getAttribute('id'), 'a', `attr name/eq gap U+${cp.toString(16)}`);
    else assert.equal(div.getAttribute('id'), null, `non-ws gap U+${cp.toString(16)}`);

  }
  for (const cp of NON_WS_CONTROLS) {
    const c = esc(cp);
    const span = parseHtmlFragment(`<span>x</${c}span>y`);
    const names = [...span.childNodes].map((n) => n.nodeName);
    // 非 tag-name 码元让 </ 名字扫描停在空名上，span 不关闭。
    assert.deepEqual(names, ['SPAN'], `stray </${cp.toString(16)}span> ignored`);
    assert.equal(span.firstChild.textContent, 'xy', `stray end token consumed U+${cp.toString(16)}`);
  }
  // `</` 后跳过空白再取名字：`</<ws>span>` 关闭 span。
  for (const cp of WS_CODEPOINTS) {
    const frag = parseHtmlFragment(`<span>x</${esc(cp)}span>y`);
    assert.equal(frag.childNodes.length, 2, `</<ws>span> closes span U+${cp.toString(16)}`);
    assert.equal(frag.childNodes[0].textContent, 'x');
    assert.equal(frag.childNodes[1].data, 'y');
  }
});

test('HOT18 tag-name 字符集：ASCII 字母数字 - _ 与结束标签名扫描/ASCII 字母开标签', () => {
  const frag = parseHtmlFragment('<my-tag_1 x=1>t</my-tag_1>tail');
  assert.equal(frag.childNodes.length, 2);
  assert.equal(frag.childNodes[0].nodeName, 'MY-TAG_1');
  assert.equal(frag.childNodes[0].getAttribute('x'), '1');
  assert.equal(frag.childNodes[0].textContent, 't');
  assert.equal(frag.childNodes[1].data, 'tail');

  // 名字在 '.' 处截断：<a.b> 解析为 <a .b>，非 <a.b>。
  const dotted = parseHtmlFragment('<a.b>t');
  assert.equal(dotted.firstChild.nodeName, 'A');
  assert.equal(dotted.firstChild.getAttribute('.b'), '');
  assert.equal(dotted.firstChild.getAttribute('b'), null);

  // 非 ASCII 字母（é）与数字/符号开头的 '<' 按文本处理（原 /[A-Za-z]/ 门）。
  for (const raw of ['<1a>', '<$x>', '<é>', '<-x>']) {
    const f = parseHtmlFragment(raw);
    assert.equal(f.childNodes.length, 1);
    assert.equal(f.childNodes[0].nodeType, 3);
    assert.equal(f.childNodes[0].data, raw);
  }
  // 大写开标签仍走元素路径。
  const upper = parseHtmlFragment('<DIV ID=Q>x</DIV>');
  assert.equal(upper.firstChild.nodeName, 'DIV');
  assert.equal(upper.firstChild.getAttribute('id'), 'Q');
  assert.equal(upper.childNodes.length, 1);
});

test('HOT18 重复属性首者胜 + 多属性循环（代替 attrs.some 闭包）', () => {
  const frag = parseHtmlFragment('<div id="a" id="b" class=c class=d x=1 y=2 x=3 title=\'t&amp;u\' data-x="1">t');
  const div = frag.firstChild;
  assert.equal(div.getAttribute('id'), 'a');
  assert.equal(div.getAttribute('class'), 'c');
  assert.equal(div.getAttribute('x'), '1');
  assert.equal(div.getAttribute('y'), '2');
  assert.equal(div.getAttribute('title'), 't&u');
  assert.equal(div.getAttribute('data-x'), '1');

  const names = Array.from({ length: 24 }, (_, k) => `p${k}="${k}"`).join(' ');
  const many = parseHtmlFragment(`<div ${names}>t`);
  assert.equal(many.firstChild.getAttribute('p0'), '0');
  assert.equal(many.firstChild.getAttribute('p23'), '23');

  // 无引号值紧跟 `/>`（锁定宽容自闭合）与 `a/>` 属性名边界。
  const sc = parseHtmlFragment('<div w=abc/><span>z</span>');
  assert.equal(sc.firstChild.nodeName, 'DIV');
  assert.equal(sc.firstChild.getAttribute('w'), 'abc');
  assert.equal(sc.firstChild.childNodes.length, 0);
  assert.equal(sc.childNodes[1].nodeName, 'SPAN');
  const bare = parseHtmlFragment('<div a/>tail');
  assert.equal(bare.firstChild.getAttribute('a'), '');
  assert.equal(bare.firstChild.childNodes.length, 0);
  assert.equal(bare.childNodes[1].data, 'tail');
});

test('HOT18 rawtext 结束标签边界：空白码元 / 非空白控制 / 前缀误匹配', () => {
  for (const cp of [0x09, 0x0a, 0x0c, 0x0d, 0x20, 0x3000, 0xfeff]) {
    const c = esc(cp);
    const frag = parseHtmlFragment(`<script>a</script${c}>b`);
    const script = frag.firstChild;
    assert.equal(script.textContent, 'a', `script closes at ws U+${cp.toString(16)}`);
    assert.equal(frag.childNodes[1].data, 'b');
  }
  // 非空白码元不构成结束边界，内容继续。
  const nbsp = parseHtmlFragment('<script>a</script\u180e>b</script>c');
  assert.equal(nbsp.firstChild.textContent, 'a</script\u180e>b');
  assert.equal(nbsp.childNodes[1].data, 'c');
  // `</scriptx>` 前缀不截断；`</script/>`、`</SCRIPT\n>` 正常关闭；EOF 未闭合收口。
  const prefix = parseHtmlFragment('<script>a</scriptx>b</script>c');
  assert.equal(prefix.firstChild.textContent, 'a</scriptx>b');
  assert.equal(prefix.childNodes[1].data, 'c');
  const slash = parseHtmlFragment('<script>a</script/>b');
  assert.equal(slash.firstChild.textContent, 'a');
  assert.equal(slash.childNodes[1].data, 'b');
  const upper = parseHtmlFragment('<STYLE>a</StYlE\n>b');
  assert.equal(upper.firstChild.nodeName, 'STYLE');
  assert.equal(upper.firstChild.textContent, 'a');
  assert.equal(upper.childNodes[1].data, 'b');
  const eof = parseHtmlFragment('<style>a</style');
  assert.equal(eof.childNodes.length, 1);
  assert.equal(eof.firstChild.textContent, 'a');
  // RCDATA 边界同规则。
  const rc = parseHtmlFragment('<title>A</title\u3000>B');
  assert.equal(rc.firstChild.textContent, 'A');
  assert.equal(rc.childNodes[1].data, 'B');
});

test('HOT18 结构等价综合样本：隐式关闭/SVG/注释/实体/pre LF 丢弃', () => {
  const html = '<!DOCTYPE html><!--c--><div a=1 a=2><p>one<p>two<ul><li>a<li>b</ul>'
    + '<pre>\nline</pre><svg viewBox="0 0 1 1"><foreignObject><p>x</p></foreignObject><circle r="1"/></svg>'
    + '<textarea>&lt;b&gt;</textarea><br><img src=a.png>';
  const snap = snapshot(parseHtmlFragment(html));
  assert.equal(
    snap,
    '#fragment[](#comment(c),DIV[a="1"](P[](#text(one)),P[](#text(two)),UL[](LI[](#text(a)),LI[](#text(b))),'
    + 'PRE[](#text(line)),'
    + 'svg[viewBox="0 0 1 1"](foreignObject[](P[](#text(x))),circle[r="1"]()),'
    + 'TEXTAREA[](#text(<b>)),BR[](),IMG[src="a.png"]()))',
  );
});

test('HOT18 多次调用返回独立对象：篡改返回值不污染后续解析（无共享缓存）', () => {
  const html = '<div id="a" class="b"><span>x</span>tail</div>';
  const first = parseHtmlFragment(html);
  const second = parseHtmlFragment(html);
  const snap = snapshot(first);
  assert.equal(snapshot(second), snap);
  // 独立实例：不共享节点、属性或子数组。
  assert.notEqual(first, second);
  assert.notEqual(first.firstChild, second.firstChild);
  assert.notEqual(first.firstChild.childNodes, second.firstChild.childNodes);
  assert.notEqual(first.firstChild.attributes, second.firstChild.attributes);

  // 篡改第一次返回值：改属性、抽掉子节点、往 childNodes 塞垃圾。
  const el = first.firstChild;
  el.setAttribute('id', 'mutated');
  el.setAttribute('class', 'bad');
  el.childNodes.length = 0;
  first.childNodes.push({ nodeType: 3, data: 'junk' });

  assert.equal(second.firstChild.getAttribute('id'), 'a');
  assert.equal(second.firstChild.getAttribute('class'), 'b');
  assert.equal(second.firstChild.childNodes.length, 2);

  const third = parseHtmlFragment(html);
  assert.equal(snapshot(third), snap);
  assert.equal(third.childNodes.length, 1);
  assert.equal(third.firstChild.getAttribute('id'), 'a');
  assert.equal(third.firstChild.childNodes[1].data, 'tail');
});
