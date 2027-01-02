import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as current from '../../src/air-vnode/serialize.mjs';
import {
  escapeText, escapeAttr, serializeNode, serializeInner, decodeEntities,
} from '../../src/air-vnode/serialize.mjs';

const BASELINE_SHA = 'ea3f87a66bc56bc07e75fc797aeda3e863820555';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../..');
const OUT_DIR = path.join(REPO_ROOT, 'out');
const BASELINE_MIRROR = path.join(OUT_DIR, `m1069-base-serialize-${process.pid}.mjs`);

const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-vnode/serialize.mjs`], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
}).replace(/\r\n/g, '\n');

const rewrittenBaseline = baselineSource.replace(
  "'./helpers.mjs'",
  JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src/air-vnode/helpers.mjs')).href),
);

let baseline = null;
fs.mkdirSync(OUT_DIR, { recursive: true });
try {
  fs.writeFileSync(BASELINE_MIRROR, rewrittenBaseline, 'utf8');
  baseline = await import(pathToFileURL(BASELINE_MIRROR).href);
} finally {
  if (fs.existsSync(BASELINE_MIRROR)) fs.unlinkSync(BASELINE_MIRROR);
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  'a', 'b', 'Z', '0', ' ', '\n', '\t', '&', '<', '>', '"', "'", '\u00a0',
  '&amp;', '&lt;', '&gt;', '&quot;', '&nbsp;', '&#38;', '&#x3C;',
  '\u{1F600}', '\u{1F680}', '\uD83D', '\uDE00', '中', '文', '\u00e9', '\\', '/',
];

function randomString(rand, maxLen = 80) {
  const len = Math.floor(rand() * maxLen);
  let s = '';
  for (let i = 0; i < len; i++) s += PIECES[Math.floor(rand() * PIECES.length)];
  return s;
}

function buildStringCorpus() {
  const list = [
    '', 'plain text only', 'hello world 123', 'no-special < > " \' here',
    '&<>"\'\u00a0', '\u00a0', '&', '<', '>', '"', "'",
    '&start plain middle end&', 'plain&', '&plain', 'plain<', '>plain',
    '&&&&', '<<<<', '>>>>', '""""', '\u00a0\u00a0\u00a0', '&<>&<>&',
    '&amp;&lt;&gt;&quot;&nbsp;', 'a&amp;b&lt;c&gt;d&quot;e&nbsp;f',
    '\u{1F600}&\u{1F680}<\u{1F600}>\u00a0\u{1F680}',
    '\uD83D&\uDE00<\uD83D>\uDE00', '中文\u00a0标签<b>属性</b>',
    'x'.repeat(127) + '&', 'x'.repeat(127) + '&' + 'y'.repeat(127),
    'x'.repeat(128), 'x'.repeat(129), '&' + 'x'.repeat(127), '&' + 'x'.repeat(5000),
    'plain '.repeat(9000),
    'plain '.repeat(4000) + '&<>\u00a0' + 'tail '.repeat(4000),
    ('abc&def<ghi>jkl"mnop\u00a0').repeat(3000),
    'line1\r\nline2\t"quoted" \'single\' & <tag> \u00a0',
  ];
  const rand = mulberry32(0x1069);
  for (let i = 0; i < 1400; i++) list.push(randomString(rand, 1 + (i % 200)));
  for (let i = 0; i < 700; i++) {
    const clean = 'abcdefghijklmnopqrstuvwxyz0123456789 _-\n\t'.repeat(1 + (i % 6));
    const at = Math.floor(rand() * (clean.length + 1));
    const sp = ['&', '<', '>', '"', '\u00a0', '&&', '<>'] [i % 7];
    list.push(clean.slice(0, at) + sp + clean.slice(at));
  }
  return list;
}

function textNode(data, parentNode = null) {
  return { nodeType: 3, data, parentNode };
}

function el(tagName, attrs = [], childNodes = [], extra = {}) {
  return {
    nodeType: 1,
    tagName,
    _tagLower: typeof tagName === 'string' ? tagName.toLowerCase() : tagName,
    _attrs: new Map(attrs),
    childNodes,
    ...extra,
  };
}

function linkParents(node, parent = null) {
  node.parentNode = parent;
  if (node.childNodes) {
    for (const c of node.childNodes) {
      if (c) linkParents(c, node);
    }
  }
  return node;
}

function buildTrees() {
  const trees = [];
  trees.push(null, undefined);
  trees.push(textNode('a&b<c>\u00a0'));
  trees.push(textNode('raw & <tag>', el('script', [], [])));
  trees.push({ nodeType: 4, data: 'cdata & <x>' });
  trees.push({ nodeType: 4, data: 'raw-cdata', parentNode: el('STYLE', [], []) });
  trees.push({ nodeType: 8, data: 'comment -- & <>' });
  trees.push({ nodeType: 99, data: 'ignored' });
  trees.push(el('br', [['title', 'a"b&c']], []));
  trees.push(el('img', [], [textNode('child')]));
  trees.push(el('svg', [['viewBox', '0 0 10 10']], [
    el('linearGradient', [['preserveAspectRatio', 'xMidYMid']], [], { _svgNamespace: true }),
    el('script', [], [textNode('a<b&c')], { _svgNamespace: true }),
  ], { _svgNamespace: true, _tagCanonical: 'svg' }));
  trees.push(el('script', [], [
    textNode('if (a < b && c > d) { s = "x&y"; }'),
    { nodeType: 4, data: 'cd < & >' },
    el('span', [], [textNode('inner <b>&</b>')]),
  ], { _tagLower: 'script' }));
  trees.push(el('textarea', [], [textNode('a<b>&c\u00a0"q"')], { _tagLower: 'textarea' }));
  trees.push({
    nodeType: 1,
    tagName: 'div',
    getAttributeNames() { return ['id', 'data-x', 'title']; },
    getAttribute(name) { return { id: 'a&b"c', 'data-x': '<v>', title: null }[name]; },
    childNodes: [textNode('hello & <world> \u00a0')],
  });
  trees.push({
    nodeType: 1,
    tagName: 'custom-box',
    _attrs: new Set([['data-a', '1&2'], ['data-b', '"q"']]),
    childNodes: [],
  });
  trees.push({
    nodeType: 11,
    childNodes: [
      textNode('frag1 &'),
      el('p', [['class', 'a"b']], [textNode('para\u00a0'), { nodeType: 8, data: 'note' }]),
      textNode('frag2 <'),
    ],
  });
  trees.push({ nodeType: 9, childNodes: [el('html', [], [el('body', [], [textNode('doc &')])])] });
  const cross = el('script', [], []);
  trees.push(linkParents(el('div', [], [
    Object.assign(textNode('inside-div <&'), { parentNode: cross }),
    Object.assign({ nodeType: 4, data: 'cdata' }, { parentNode: cross }),
  ])));

  const TAGS = ['div', 'span', 'p', 'br', 'img', 'input', 'script', 'style', 'textarea', 'title',
    'svg', 'g', 'linearGradient', 'SCRIPT', 'STYLE', 'custom-tag', 'hr', 'wbr'];
  const ATTRS = ['id', 'class', 'title', 'data-x', 'viewBox', 'preserveAspectRatio', 'href', 'disabled'];
  const ATTR_VALS = ['', 'plain', 'a&b"c', '<tag>', '\u00a0nbsp\u00a0', 'x"y&z<w>', null, undefined];
  const TEXTS = ['', 'plain text', 'a&b<c>d\u00a0', '&amp; &lt; &nbsp;', '"quotes" \'single\'',
    '\u{1F600}\u{1F680}&<>', null, undefined, '中\u00a0文'];

  function randomNode(rand, depth) {
    if (depth <= 0) {
      const r = rand();
      if (r < 0.55) return textNode(TEXTS[Math.floor(rand() * TEXTS.length)]);
      if (r < 0.75) return { nodeType: 8, data: TEXTS[Math.floor(rand() * TEXTS.length)] };
      if (r < 0.9) return { nodeType: 4, data: TEXTS[Math.floor(rand() * TEXTS.length)] };
      return el('br', [], []);
    }
    const kind = rand();
    if (kind < 0.12) return { nodeType: 11, childNodes: randomKids(rand, depth) };
    if (kind < 0.16) return { nodeType: 9, childNodes: randomKids(rand, depth) };
    if (kind < 0.28) return textNode(TEXTS[Math.floor(rand() * TEXTS.length)]);
    const tag = TAGS[Math.floor(rand() * TAGS.length)];
    const isSvg = tag === 'svg' || tag === 'g' || tag === 'linearGradient' || rand() < 0.12;
    const attrCount = Math.floor(rand() * 4);
    const attrs = [];
    for (let a = 0; a < attrCount; a++) {
      attrs.push([ATTRS[Math.floor(rand() * ATTRS.length)], ATTR_VALS[Math.floor(rand() * ATTR_VALS.length)]]);
    }
    const node = el(tag, attrs, randomKids(rand, depth), {
      _svgNamespace: isSvg,
      _tagCanonical: isSvg && tag === 'linearGradient' ? 'linearGradient' : tag,
    });
    return node;
  }

  function randomKids(rand, depth) {
    const n = Math.floor(rand() * 6);
    const kids = [];
    for (let i = 0; i < n; i++) kids.push(randomNode(rand, depth - 1));
    return kids;
  }

  const rand = mulberry32(0x51e11a);
  for (let i = 0; i < 320; i++) {
    const root = randomNode(rand, 4);
    linkParents(root, null);
    trees.push(root);
  }
  return trees;
}

test('serialize.mjs public export surface matches the fixed baseline sha', () => {
  assert.equal(BASELINE_SHA.length, 40);
  assert.deepEqual(Object.keys(current).sort(), Object.keys(baseline).sort());
  assert.deepEqual(Object.keys(current).sort(), [
    'decodeEntities', 'escapeAttr', 'escapeText', 'serializeInner', 'serializeNode',
  ]);
  for (const key of Object.keys(current)) {
    assert.equal(typeof current[key], 'function');
    assert.equal(current[key].length, baseline[key].length, `${key}.length`);
  }
});

test('escapeText and escapeAttr match baseline across 2,000+ directed and random strings', () => {
  const corpus = buildStringCorpus();
  assert.ok(corpus.length > 2000, `corpus size ${corpus.length}`);
  for (let i = 0; i < corpus.length; i++) {
    const s = corpus[i];
    assert.equal(escapeText(s), baseline.escapeText(s), `escapeText #${i} len=${s.length}`);
    assert.equal(escapeAttr(s), baseline.escapeAttr(s), `escapeAttr #${i} len=${s.length}`);
  }
});

test('escapeText and escapeAttr handle non-string coercion and memo eviction like baseline', () => {
  const values = [null, undefined, true, false, 0, -42, 3.14, 1e21, NaN, Infinity, 10n, Symbol('s&<>')];
  for (const v of values) {
    assert.equal(escapeText(v), baseline.escapeText(v));
    assert.equal(escapeAttr(v), baseline.escapeAttr(v));
  }
  let calls = 0;
  const obj = { toString() { calls++; return `v${calls}&<"`; } };
  const objBase = { toString() { return `v${calls}&<"`; } };
  for (let i = 0; i < 5; i++) {
    assert.equal(escapeText(obj), baseline.escapeText(objBase));
  }
  assert.equal(calls, 5);
  for (let i = 0; i < 1200; i++) {
    const s = `memo-key-${i}${i % 2 ? '&' : '<'}\u00a0"`;
    assert.equal(escapeText(s), baseline.escapeText(s));
    assert.equal(escapeAttr(s), baseline.escapeAttr(s));
    assert.equal(escapeText(s), baseline.escapeText(s));
  }
});

test('serializeNode and serializeInner match baseline across 300+ nested trees', () => {
  const trees = buildTrees();
  assert.ok(trees.length > 300, `trees count ${trees.length}`);
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i];
    assert.equal(serializeNode(t), baseline.serializeNode(t), `serializeNode tree #${i}`);
    assert.equal(serializeInner(t), baseline.serializeInner(t), `serializeInner tree #${i}`);
    if (t && Array.isArray(t.childNodes)) {
      const innerKids = t.childNodes.map((c) => serializeNode(c)).join('');
      const baseKids = t.childNodes.map((c) => baseline.serializeNode(c)).join('');
      assert.equal(innerKids, baseKids, `per-child serializeNode tree #${i}`);
    }
  }
});

test('deeply nested trees and decodeEntities remain identical to baseline', () => {
  let deep = textNode('leaf & <b>\u00a0');
  for (let d = 0; d < 200; d++) {
    deep = el(d % 3 === 0 ? 'span' : d % 7 === 0 ? 'script' : 'div', [['data-d', `${d}&"`]], [deep]);
  }
  linkParents(deep, null);
  assert.equal(serializeNode(deep), baseline.serializeNode(deep));
  assert.equal(serializeInner(deep), baseline.serializeInner(deep));
  const entityInputs = ['&amp;&lt;&gt;&quot;&nbsp;', '&notit; &notin; &ampx &amp=', '&#0; &#x80; &#x110000;', 'plain & text'];
  for (const s of entityInputs) {
    assert.equal(decodeEntities(s), baseline.decodeEntities(s));
    assert.equal(decodeEntities(s, { inAttribute: true }), baseline.decodeEntities(s, { inAttribute: true }));
  }
});

test('getter read counts and evaluation order match baseline for children and escapes', () => {
  function makeCountingTree(rawParent) {
    const log = [];
    const parent = el(rawParent ? 'script' : 'div', [['id', 'p']], []);
    const kids = [
      { nodeType: 3, get data() { log.push('d0'); return 'a&b'; } },
      { nodeType: 4, get data() { log.push('d1'); return 'c&d'; } },
      { nodeType: 8, get data() { log.push('d2'); return 'cm'; } },
      { nodeType: 3, get data() { log.push('d3'); return '<raw>&'; }, get parentNode() { log.push('p3'); return parent; } },
    ];
    const strayParent = el('script', [], []);
    Object.defineProperty(kids[3], 'parentNode', {
      get() { log.push('p3'); return strayParent; },
    });
    parent.childNodes = kids;
    return { parent, log };
  }
  for (const rawParent of [false, true]) {
    const a = makeCountingTree(rawParent);
    const b = makeCountingTree(rawParent);
    assert.equal(serializeNode(a.parent), baseline.serializeNode(b.parent));
    assert.deepEqual(a.log, b.log);
    a.log.length = 0;
    b.log.length = 0;
    assert.equal(serializeInner(a.parent), baseline.serializeInner(b.parent));
    assert.deepEqual(a.log, b.log);
  }
  const makeCustom = () => {
    const state = { calls: 0 };
    return {
      state,
      obj: {
        toString() {
          state.calls++;
          return state.calls % 2 === 0 ? 'no-special' : 'has&special';
        },
      },
    };
  };
  const c1 = makeCustom();
  const c2 = makeCustom();
  for (let i = 0; i < 6; i++) {
    assert.equal(escapeText(c1.obj), baseline.escapeText(c2.obj));
    assert.equal(c1.state.calls, c2.state.calls);
    assert.equal(escapeAttr(c1.obj), baseline.escapeAttr(c2.obj));
    assert.equal(c1.state.calls, c2.state.calls);
  }
});
