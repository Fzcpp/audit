import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseHtmlFragment } from '../../src/air-vnode/html-parser.mjs';
import { createDocument } from '../../src/air-vnode/document.mjs';
import { serializeNode, serializeInner } from '../../src/air-vnode/serialize.mjs';
import { VElement, VText, VComment, VFragment, VCDataSection } from '../../src/air-vnode/nodes.mjs';

const BASELINE_SHA = '8b99aaf57266fbe8905eb563303737852ad44378';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const OUT_DIR = path.join(REPO_ROOT, 'out');
const BASELINE_MIRROR = path.join(OUT_DIR, `m1058-base-html-parser-${process.pid}.mjs`);

const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-vnode/html-parser.mjs`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
}).replace(/\r\n/g, '\n');

const rewrittenBaseline = baselineSource
  .replace("'./nodes.mjs'", JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src/air-vnode/nodes.mjs')).href))
  .replace("'./serialize.mjs'", JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src/air-vnode/serialize.mjs')).href))
  .replace("'./helpers.mjs'", JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src/air-vnode/helpers.mjs')).href));

let baseParseHtmlFragment = null;
fs.mkdirSync(OUT_DIR, { recursive: true });
try {
  fs.writeFileSync(BASELINE_MIRROR, rewrittenBaseline, 'utf8');
  const mod = await import(pathToFileURL(BASELINE_MIRROR).href);
  baseParseHtmlFragment = mod.parseHtmlFragment;
  assert.equal(typeof baseParseHtmlFragment, 'function');
  assert.deepEqual(Object.keys(mod).sort(), ['decodeEntities', 'parseHtmlFragment']);
} finally {
  if (fs.existsSync(BASELINE_MIRROR)) fs.unlinkSync(BASELINE_MIRROR);
}

function classOf(node) {
  if (node instanceof VFragment) return 'VFragment';
  if (node instanceof VElement) return 'VElement';
  if (node instanceof VText) return 'VText';
  if (node instanceof VComment) return 'VComment';
  if (node instanceof VCDataSection) return 'VCDataSection';
  return typeof node;
}

function snapshotTree(node, seen = new Set()) {
  assert.ok(!seen.has(node), 'no cycles in parsed tree');
  seen.add(node);
  const proto = Object.getPrototypeOf(node);
  const protoChain = [];
  let p = proto;
  while (p && protoChain.length < 8) {
    protoChain.push(p.constructor ? p.constructor.name : String(p));
    p = Object.getPrototypeOf(p);
  }
  const attrs = [];
  if (node.attributes && typeof node.attributes[Symbol.iterator] === 'function') {
    for (const pair of node.attributes) attrs.push([pair[0], pair[1]]);
  }
  const children = [];
  if (node.childNodes) {
    for (const child of node.childNodes) children.push(snapshotTree(child, seen));
  }
  seen.delete(node);
  return {
    cls: classOf(node),
    protoChain,
    sameProtoAsFresh: node.nodeType === 3
      ? proto === Object.getPrototypeOf(new VText(''))
      : node.nodeType === 8
        ? proto === Object.getPrototypeOf(new VComment(''))
        : node.nodeType === 4
          ? proto === Object.getPrototypeOf(new VCDataSection(''))
          : node.nodeType === 11
            ? proto === Object.getPrototypeOf(new VFragment())
            : node.nodeType === 1
              ? (node._svgNamespace ? proto === Object.getPrototypeOf(parseHtmlFragment('<svg><g/></svg>').firstChild.firstChild) : proto === Object.getPrototypeOf(new VElement('div')))
              : proto != null,
    nodeType: node.nodeType,
    nodeName: node.nodeName,
    tagName: node.tagName ?? null,
    localName: node.localName ?? null,
    namespaceURI: node.namespaceURI ?? null,
    _tagLower: node._tagLower ?? null,
    _svgNamespace: node._svgNamespace ?? null,
    data: node.data ?? null,
    textContent: node.textContent,
    attrs,
    childCount: node.childNodes ? node.childNodes.length : 0,
    children,
  };
}

function compareWithBaseline(label, html, options, optFactory) {
  const optA = optFactory ? optFactory(options) : options;
  const optB = optFactory ? optFactory(options) : options;
  let a;
  let b;
  let errA = null;
  let errB = null;
  try { a = baseParseHtmlFragment(html, optA); } catch (e) { errA = e; }
  try { b = parseHtmlFragment(html, optB); } catch (e) { errB = e; }
  assert.equal(Boolean(errB), Boolean(errA), `${label}: error presence mismatch (${errA} vs ${errB})`);
  if (errA) {
    assert.equal(errB.constructor, errA.constructor, `${label}: error ctor mismatch`);
    assert.equal(errB.message, errA.message, `${label}: error message mismatch`);
    return;
  }
  assert.deepEqual(snapshotTree(b), snapshotTree(a), `${label}: tree snapshot mismatch for ${JSON.stringify(html)}`);
  assert.equal(serializeNode(b), serializeNode(a), `${label}: serializeNode mismatch`);
  assert.equal(serializeInner(b), serializeInner(a), `${label}: serializeInner mismatch`);
  assert.equal(Object.getPrototypeOf(b), Object.getPrototypeOf(a), `${label}: fragment prototype mismatch`);
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const FIXED_CASES = [
  '',
  '<',
  '<<',
  '<<<div',
  'plain text only with no tags & entities &amp; &bogus; &#x1F600; &#0;',
  '<div></div>',
  '<DIV CLASS="Foo" class=bar ID=x id=y disabled data-X=1 data-x=2>',
  "<input type='text' value=abc/>def",
  '<div a=foo/>bar</div>',
  '<div a=foo/ >bar</div>',
  '<div a=/>bar</div>',
  '<div a=/ >bar</div>',
  '<div a="unterminated',
  "<div a='unterminated",
  '<div a=',
  '<div a="x"b=y>',
  '<div / >',
  '<div //>',
  '<div /id=x>',
  '<div == = =foo>',
  '<div a = "b" c = d>',
  '<br>', '<br/>', '<br />', '</br>', '</br>', '<BR>', '</BR>',
  '<img src=x><span>after</span>',
  '<hr><meta charset=utf-8><link rel=x><input><wbr>',
  '<script>if(a<b){}</script><p>after</p>',
  '<script>if(a<b){}</script',
  '<script>var s="</scriptx>";</script>',
  '<SCRIPT>1 < 2 &amp;</SCRIPT>',
  '<style>.a>b{} @media (max-width: 10px) { .b { content: "<div>"; } }</style>',
  '<style>.a{}</style foo="bar"><div>x</div>',
  '<textarea>\nhello &amp; <b>world</b></textarea>',
  '<title>\r\nhello &lt;b&gt;</title>',
  '<pre>\nhello</pre><pre>\r\nworld</pre><pre>\n\nthird</pre>',
  '<listing>\nfoo</listing>',
  '<pre><span></span>\nnot-dropped</pre>',
  '<pre><!-- c -->\ntext</pre>',
  '<pre>\n\n</pre>',
  '<pre>\n<script>if(a<b){}</script>\nafter',
  '<ul><li>one<li>two<ul><li>inner</ul><li>three</ul>',
  '<dl><dt>t1<dd>d1<dt>t2<dd>d2</dl>',
  '<table><thead><tr><th>h1<th>h2<tbody><tr><td>c1<td>c2<tr><td>c3</table>',
  '<table><tr><td><table><tr><td>inner</td></tr></table><td>next',
  '<select><optgroup label=a><option>1<option>2<optgroup label=b><option>3</select>',
  '<button>a<button>b</button>c</button>',
  '<a href=1>a<a href=2>b</a>c</a>',
  '<form><form>x</form>y</form>',
  '<h1>a<h2>b<h3>c</h3>d',
  '<p>one<p>two<div>three</div>',
  '<p>a</p></p>',
  '<button></p></button>',
  '<p><button></p></button>',
  '<p>a<button>b</p>c</button>',
  '<div></span></div></div>',
  '</div></p></br><//></>< /div>',
  '</  div  >text',
  '</p extra="x">',
  '<!-- normal comment --><div>x</div>',
  '<!-- comment with > inside --><p>y</p>',
  '<!-->',
  '<!--->',
  '<!---->',
  '<!-- unclosed comment <div>',
  '<!-- bang close --!><span>ok</span>',
  '<!-- both --> and --!><i>t</i>',
  '<![CDATA[some <raw> & data]]><div>next</div>',
  '<![CDATA[unclosed cdata',
  '<!DOCTYPE html><html><body>x</body></html>',
  '<?xml version="1.0"?><root/>',
  '<![if IE]>conditional<![endif]>',
  '<svg viewBox="0 0 10 10" preserveAspectRatio="xMidYMid"><linearGradient id=g/><clipPath><rect/></clipPath><foreignObject><div class="X"><br><svg><title>t</title><script>1<2</script></svg></div></foreignObject><title>svg title <b>x</b></title><script>1<2</script></svg>',
  '<svg><title><b>nested</b></title><p>in svg</p><br></svg>',
  '<svg><foreignObject><p>a</p></foreignObject><circle/></svg>',
  '<math><mi>x</mi><annotation-xml><svg><g/></svg></annotation-xml></math>',
  '<template><div><li>a<li>b</div></template>',
  '<div title="&amp;&lt;&gt;&quot;&#39;&apos;&nbsp;&copy;&notit;&notin;&notin;&frac12;&#x1F600;&#128512;&#0;&#xD800;&#x110000;&fake;">&amp;&lt;&gt;&quot;&#39;&copy&notit;&not=</div>',
  '<div data-&="&amp= &ampx &amp1 &notin &notit; &lt= &lt0">',
  'text &amp text &lt text &gt &quot &#39 &#x41 &#65 &nbsp123',
  '\u00a0\u2000\u2028\u3000\ufeff<div\u00a0id\u00a0=\u00a0"x"\u00a0>\u200btext</div>',
  '<div\u0000id="x">\u0000</div>',
  'İ<script>var a = "İ</scriptx>";</script><div>after-unicode</div>',
  'ſ<script>if (ſ < 2) {}</script>',
  '<div a="&amp;" b="&amp;c" c="x&amp;y">t&amp;u</div>',
];

function buildGeneratedCases(count) {
  const rng = makeRng(0x1058c0de);
  const pick = (arr) => arr[Math.floor(rng() * arr.length)];
  const tags = ['div', 'span', 'p', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
    'select', 'optgroup', 'option', 'button', 'a', 'form', 'h1', 'h3', 'pre', 'listing', 'script', 'style', 'textarea',
    'title', 'template', 'br', 'img', 'input', 'hr', 'meta', 'link', 'wbr', 'svg', 'g', 'foreignObject', 'linearGradient', 'custom-tag'];
  const attrs = [
    'id="a1"', "id='b&amp;c'", 'class=x', 'class="y z"', 'data-k=v', 'data-K="&quot;&amp;"',
    'hidden', 'disabled', 'x=1/ y=2', 'title="a>b<c"', "title='it&apos;s'", 'viewBox="0 0 1 1"',
    'x=unquoted/', 'a=&notit;&amp;', 'b=&not=1', 'c="&lt;script&gt;"', 'dup="1" dup="2"',
    '=bad', '/weird', 'a', 'b = " spaced "',
  ];
  const texts = [
    'hello', ' &amp; &lt; &gt; &#39; ', '&notit; &fake; &#xzz; &#;', '\n', '\r\n\n', '  spaced  ',
    'a < b > c', 'text </span', '中文😀İſ', '<', '<<', '<<<', ']]>', '-->', '--!>',
  ];
  const specials = [
    '<!-- c > d -->', '<!-->', '<!--->', '<!--x--!>', '<![CDATA[x < y & z]]>', '<!DOCTYPE html>', '<?pi x?>',
    '</div>', '</p>', '</br>', '</span extra>', '<//>', '</>', '<!bad', '<?bad', '<', '</', '< ', '</ ',
  ];
  const out = [];
  for (let c = 0; c < count; c++) {
    const parts = [];
    const pieces = 3 + Math.floor(rng() * 25);
    for (let k = 0; k < pieces; k++) {
      const r = rng();
      if (r < 0.42) {
        const t = pick(tags);
        const upper = rng() < 0.25 ? t.toUpperCase() : t;
        const ac = Math.floor(rng() * 4);
        let aStr = '';
        for (let a = 0; a < ac; a++) aStr += (rng() < 0.85 ? ' ' : pick(['\t', '\n', '\u00a0', ''])) + pick(attrs);
        const close = rng() < 0.2 ? (rng() < 0.5 ? '/>' : ' />') : '>';
        parts.push(`<${upper}${aStr}${close}`);
      } else if (r < 0.68) {
        const t = pick(tags);
        parts.push(rng() < 0.3 ? `</  ${t.toUpperCase()} >` : `</${t}>`);
      } else if (r < 0.86) {
        parts.push(pick(texts));
      } else {
        parts.push(pick(specials));
      }
    }
    if (rng() < 0.3) parts.push('</div></span></table>');
    out.push(parts.join(''));
  }
  out.push('x'.repeat(20000) + '&amp;' + 'y'.repeat(20000));
  out.push('<div>' + 'abc &amp; def <span>ghi</span> '.repeat(1500) + '</div>');
  out.push('<script>' + 'if (a<b && c>d) { s += "&amp;"; }\n'.repeat(600) + '</script><p>tail</p>');
  out.push('<ul>' + '<li>item &amp; <b>bold</b>'.repeat(1200) + '</ul>');
  return out;
}

test('M1058 对拍基线（固定 SHA）：全部固定刁钻 HTML 样本递归快照/原型/序列化一致', () => {
  assert.ok(baseParseHtmlFragment, 'baseline loaded');
  for (let idx = 0; idx < FIXED_CASES.length; idx++) {
    compareWithBaseline(`fixed#${idx}`, FIXED_CASES[idx]);
  }
});

test('M1058 对拍基线（固定 SHA）：600+ 随机畸形/嵌套/实体/SVG/rawtext 组合样本', () => {
  const generated = buildGeneratedCases(600);
  assert.ok(generated.length >= 600);
  for (let idx = 0; idx < generated.length; idx++) {
    compareWithBaseline(`gen#${idx}`, generated[idx]);
  }
});

test('M1058 对拍基线：options（ownerDocument/inSvg/contextElement）与异常/非字符串输入一致', () => {
  const doc = createDocument();
  const svgEl = doc.createElementNS('http://www.w3.org/2000/svg', 'g');
  const foEl = doc.createElementNS('http://www.w3.org/2000/svg', 'foreignObject');
  const divEl = doc.createElement('div');
  const samples = [
    '<div><svg viewBox="0 0 5 5"><circle/><foreignObject><span>s</span></foreignObject></svg><br>t</div>',
    '<circle/><path d="M0 0"/><foreignObject><div>x</div></foreignObject>',
    '<title>a &amp; b</title><br>',
    '',
  ];
  const optionSets = [
    {},
    { ownerDocument: doc },
    { inSvg: true },
    { inSvg: false },
    { inSvg: true, ownerDocument: doc },
    { contextElement: svgEl },
    { contextElement: foEl },
    { contextElement: divEl },
    { contextElement: { nodeType: 1, _svgNamespace: true, _tagLower: 'g' } },
    null,
    undefined,
  ];
  for (let oi = 0; oi < optionSets.length; oi++) {
    const opts = optionSets[oi];
    for (const s of samples) {
      const docA = createDocument();
      const docB = createDocument();
      const mkOpts = (d) => {
        if (!opts) return opts;
        const o = { ...opts };
        if (o.ownerDocument === doc) o.ownerDocument = d;
        return o;
      };
      const a = baseParseHtmlFragment(s, mkOpts(docA));
      const b = parseHtmlFragment(s, mkOpts(docB));
      assert.deepEqual(snapshotTree(b), snapshotTree(a), `options#${oi} html=${s}`);
      assert.equal(serializeNode(b), serializeNode(a));
      if (opts && opts.ownerDocument) {
        assert.equal(b.ownerDocument, docB);
        assert.equal(a.ownerDocument, docA);
      }
    }
  }
  const nonStrings = [null, undefined, 123, true, false, { toString() { throw new RangeError('boom-toString'); } }, Symbol('sym')];
  for (let bi = 0; bi < nonStrings.length; bi++) {
    compareWithBaseline(`non-string#${bi}`, nonStrings[bi]);
  }
  compareWithBaseline('getter throws on options.ownerDocument', '<div>x</div>', null, () => {
    return { get ownerDocument() { throw new TypeError('opt-getter-boom'); } };
  });
});

test('M1058 属性顺序与重复属性首者胜显式校验', () => {
  const frag = parseHtmlFragment('<div Z="1" a="2" M="3" a="4" b = "5" class=x data-q=\'&amp;\'></div>');
  const el = frag.firstChild;
  const entries = [];
  for (const pair of el.attributes) entries.push([pair[0], pair[1]]);
  assert.deepEqual(entries, [
    ['z', '1'], ['a', '2'], ['m', '3'], ['b', '5'], ['class', 'x'], ['data-q', '&'],
  ]);
});

test('M1058 基线镜像临时文件已清理', () => {
  assert.equal(fs.existsSync(BASELINE_MIRROR), false);
});
