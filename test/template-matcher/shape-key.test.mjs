import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import {
  DEFAULT_STATE_CLASSES,
  analyzeShapeKeys,
  componentShapeKey,
  computeBaseShapeKeys,
  computeShapeKeys,
  normalizeClasses,
  parseShapeSignature,
  sha256Hex,
  shapeKeysFromSignature,
  tagShapeKey,
} from '../../src/template-matcher/shape-key.mjs';
import { analyzeSkeleton } from '../../tools/m0/skeleton.mjs';

const auditRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function readJsonLf(relPath) {
  return JSON.parse(fs.readFileSync(path.join(auditRoot, relPath), 'utf8').replace(/\r\n?/g, '\n'));
}

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function signatureTreeToHtml(node) {
  if (node.tag === 'root') return node.children.map(signatureTreeToHtml).join('');
  const cls = node.classes.length ? ` class="${node.classes.join(' ')}"` : '';
  return `<${node.tag}${cls}>${node.children.map(signatureTreeToHtml).join('')}</${node.tag}>`;
}

test('跨模块等价对拍：220 个随机 HTML 片段的 tagShapeKey/componentShapeKey 与 tools/m0 analyzeSkeleton 完全一致', () => {
  const rng = makeRng(0x20261224);
  const tags = ['div', 'span', 'button', 'b', 'i', 'ul', 'li', 'p', 'img', 'svg', 'path', 'br', 'section', '__M0_EXPR_21__'];
  const classPool = [
    'card', 'rarity-common', 'rarity-rare', 'cost', 'name', 'key', 'lvl', 'is-selected', 'in-deck',
    '0', '12', '__M0_EXPR_0__', 'rarity-__M0_EXPR_1__', 'x__M0_EXPR_2__y', 'detail-stat', 'a-b_c',
  ];

  const randClasses = () => {
    const n = Math.floor(rng() * 6);
    const parts = [];
    for (let i = 0; i < n; i += 1) parts.push(classPool[Math.floor(rng() * classPool.length)]);
    return parts.join(rng() < 0.3 ? '  ' : ' ');
  };

  const randElement = (depth) => {
    const tag = tags[Math.floor(rng() * tags.length)];
    const cls = randClasses();
    const extraAttr = rng() < 0.4 ? ` data-id="${Math.floor(rng() * 10)}"` : '';
    const clsAttr = cls || rng() < 0.2 ? ` class="${cls}"` : '';
    if (tag === 'img' || tag === 'br') return `<${tag}${clsAttr}${extraAttr}>`;
    let inner = '';
    if (depth > 0) {
      const kids = Math.floor(rng() * 4);
      for (let k = 0; k < kids; k += 1) {
        if (rng() < 0.25) inner += `text-${k}__M0_EXPR_${k}__`;
        else inner += randElement(depth - 1);
        if (rng() < 0.2) inner += '<!-- note -->';
      }
    }
    if (tag === '__M0_EXPR_21__') return `<${tag}${clsAttr}>${inner}`;
    return `<${tag}${clsAttr}${extraAttr}>${inner}</${tag}>`;
  };

  for (let sample = 0; sample < 220; sample += 1) {
    const topCount = 1 + Math.floor(rng() * 3);
    let html = '';
    for (let t = 0; t < topCount; t += 1) html += randElement(3);
    const ours = computeShapeKeys(html);
    const m0 = analyzeSkeleton(html);
    assert.equal(ours.tagShapeKey, m0.tagShapeKey, `sample ${sample} tagShapeKey`);
    assert.equal(ours.tagShapeSignature, m0.tagShapeSignature, `sample ${sample} tagShapeSignature`);
    assert.equal(ours.componentShapeKey, m0.componentShapeKey, `sample ${sample} componentShapeKey`);
    assert.equal(ours.componentShapeSignature, m0.componentShapeSignature, `sample ${sample} componentShapeSignature`);
    assert.equal(tagShapeKey(html), m0.tagShapeKey);
    assert.equal(componentShapeKey(html), m0.componentShapeKey);
    assert.match(ours.componentShapeKey, /^cs_[0-9a-f]{16}$/);
  }
});

test('节点描述对象 { tagName, classes, staticAttrs, childTagNames/children, childSummary } 与对应 HTML 的 key 一致', () => {
  const html = '<button class="card rarity-common"><span class="cost">3</span><span class="name">骑士</span><img src="a.png"></button>';
  const fromHtml = computeShapeKeys(html);
  const m0 = analyzeSkeleton(html);

  const viaChildren = computeShapeKeys({
    tagName: 'button',
    classes: ['rarity-common', 'card'],
    staticAttrs: { type: 'button' },
    parentTagName: 'div',
    children: [
      { tagName: 'span', classes: 'cost' },
      { tagName: 'span', classes: ['name'] },
      { tagName: 'img' },
    ],
  });
  assert.equal(viaChildren.componentShapeKey, fromHtml.componentShapeKey);
  assert.equal(viaChildren.componentShapeKey, m0.componentShapeKey);
  assert.equal(viaChildren.tagShapeKey, m0.tagShapeKey);

  const viaChildTagNames = computeShapeKeys({
    tagName: 'button',
    staticAttrs: { class: 'card rarity-common' },
    childTagNames: ['span', 'span', 'img'],
  });
  assert.equal(viaChildTagNames.tagShapeKey, m0.tagShapeKey);

  const viaSummary = computeShapeKeys({
    tagName: 'div',
    classes: 'detail-stat',
    childSummary: 'span(),b()',
  });
  assert.equal(viaSummary.componentShapeSignature, 'root(div.detail-stat(span(),b()))');
  assert.equal(viaSummary.componentShapeKey, analyzeSkeleton('<div class="detail-stat"><span></span><b></b></div>').componentShapeKey);

  const fragViaChildTagNames = computeShapeKeys({ fragment: true, childTagNames: ['img', 'i'] });
  assert.equal(fragViaChildTagNames.componentShapeKey, analyzeSkeleton('<img><i></i>').componentShapeKey);
});

test('纯 JS sha256Hex 与 node:crypto 在 ASCII、UTF-8 多字节、emoji 代理对与分组边界上一致', () => {
  const samples = [
    '',
    'abc',
    'root(span.rarity())',
    '骑士 🎉 圣水',
    'a'.repeat(55),
    'a'.repeat(56),
    'a'.repeat(63),
    'a'.repeat(64),
    '中'.repeat(22),
  ];
  for (const s of samples) {
    assert.equal(sha256Hex(s), createHash('sha256').update(s, 'utf8').digest('hex'));
  }
});

test('M0a 真实报告回归：全部 45 个 topTemplates 的 shape key 非空、格式正确且可由签名 HTML 复现', () => {
  const m0a = readJsonLf('reports/m0a/m0a-results.json');
  let total = 0;
  for (const game of m0a.games) {
    for (const t of game.topTemplates) {
      total += 1;
      assert.match(t.componentShapeKey, /^cs_[0-9a-f]{16}$/);
      assert.ok(typeof t.tagShapeKey === 'string' && t.tagShapeKey.startsWith('root(') && t.tagShapeKey.endsWith(')'));
      assert.ok(typeof t.templateSourceId === 'string' && /:\d+:\d+$/.test(t.templateSourceId));

      const html = signatureTreeToHtml(parseShapeSignature(t.componentShapeSignature));
      assert.equal(componentShapeKey(html), t.componentShapeKey, `${game.id} ${t.templateSourceId} componentShapeKey`);
      assert.equal(tagShapeKey(html), t.tagShapeKey, `${game.id} ${t.templateSourceId} tagShapeKey`);
      assert.equal(computeShapeKeys(html).componentShapeSignature, t.componentShapeSignature);
    }
  }
  assert.equal(total, 45);
});

test('normalizeClasses 区分静态保留类与运行期动态/状态排除类，支持 dynamicTokens 多形态', () => {
  const got = normalizeClasses('card is-selected in-deck rarity-common 3 rarity-__M0_EXPR_0__ __M0_EXPR_1__ cost');
  assert.deepEqual(got, ['card', 'cost']);

  assert.deepEqual(normalizeClasses(['card', 'cost', 'is-active', 'rarity-epic', '0']), ['card', 'cost']);
  assert.deepEqual(normalizeClasses('card anim-glow my-dyn', ['my-dyn'], { statePrefixes: [] }), ['anim-glow', 'card']);
  assert.deepEqual(normalizeClasses('card anim-glow anim-spin cost', /^anim-/, { statePrefixes: [] }), ['card', 'cost']);
  assert.deepEqual(normalizeClasses('card foo-bar cost', (tok) => tok.startsWith('foo'), { statePrefixes: [] }), ['card', 'cost']);

  const m0Like = normalizeClasses('card rarity-common is-selected 12', null, { keepStateClasses: true });
  assert.deepEqual(m0Like, ['12', 'card', 'is-selected', 'rarity-common']);

  assert.ok(DEFAULT_STATE_CLASSES.includes('in-deck'));
  assert.ok(!DEFAULT_STATE_CLASSES.includes('card'));

  const withState = computeShapeKeys('<span class="rarity rarity-common is-selected">普通</span>');
  const baseOfState = computeBaseShapeKeys('<span class="rarity rarity-common is-selected">普通</span>');
  const cleanRarity = computeShapeKeys('<span class="rarity"></span>');
  assert.notEqual(withState.componentShapeKey, cleanRarity.componentShapeKey);
  assert.equal(baseOfState.componentShapeKey, cleanRarity.componentShapeKey, 'span.rarity 结构类保留，rarity-common/is-selected 状态类剔除');

  const analyzed = analyzeShapeKeys('<div><span></span></div>', { includeTree: true });
  assert.ok(analyzed.tree && Array.isArray(analyzed.tree.children));
  assert.equal(analyzed.elementCount, 2);
});

test('src/template-matcher/*.mjs browser-safe：无 node: 导入、无 DOM 全局依赖、无动态代码执行、LF 换行', () => {
  const srcDir = path.join(auditRoot, 'src', 'template-matcher');
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.mjs'));
  assert.ok(files.length >= 3);
  for (const f of files) {
    const raw = fs.readFileSync(path.join(srcDir, f), 'utf8');
    assert.ok(!raw.includes('\r'), `${f} must use LF line endings`);
    const text = raw.replace(/\r\n?/g, '\n');
    assert.ok(!/from\s+['"]node:/.test(text), `${f} imports node:*`);
    assert.ok(!/import\s*\(\s*['"]node:/.test(text), `${f} dynamic-imports node:*`);
    assert.ok(!/\beval\s*\(/.test(text), `${f} contains eval call`);
    assert.ok(!/new\s+Function\b/.test(text), `${f} contains Function constructor`);
    assert.ok(!/\bwindow\s*\./.test(text), `${f} references window global`);
    assert.ok(!/\bdocument\s*\./.test(text), `${f} references document global`);
  }
});
test('M131 对抗回归：shapeKeysFromSignature 标签大小写不敏感，与 HTML 直算一致', () => {
  const fromSig = shapeKeysFromSignature('root(DIV.Box())');
  const fromHtml = computeShapeKeys('<div class="Box"></div>');
  assert.equal(fromSig.componentShapeKey, fromHtml.componentShapeKey, '大写标签签名应与小写 HTML 同键');
  assert.equal(fromSig.tagShapeKey, 'root(div())');
  const nested = shapeKeysFromSignature('root(DIV(SPAN.Box(),B()))');
  assert.equal(nested.tagShapeKey, 'root(div(span(),b()))');
  assert.equal(shapeKeysFromSignature('root(div.b.a())').componentShapeKey, shapeKeysFromSignature('root(div.a.b())').componentShapeKey, '签名类序不影响 componentShapeKey');
});

test('M200 补强：类序/重复类不影响 shape key；空与非字符串输入给出空根签名且不抛错', () => {
  const ab = computeShapeKeys('<div class="a b">x</div>');
  const baDup = computeShapeKeys('<div class="b a b a">x</div>');
  assert.equal(baDup.componentShapeKey, ab.componentShapeKey, 'HTML 类序与重复类不得改变 componentShapeKey');
  const viaDesc = computeShapeKeys({ tagName: 'div', classes: ['b', 'a', 'b'] });
  assert.equal(viaDesc.componentShapeKey, ab.componentShapeKey, '描述符 classes 乱序+重复应与 HTML 同键');

  for (const input of ['', '   ', null, undefined, 42]) {
    const keys = computeShapeKeys(input);
    assert.equal(keys.elementCount, 0, `空输入 elementCount 应为 0: ${String(input)}`);
    assert.equal(keys.tagShapeSignature, 'root()');
    assert.equal(keys.componentShapeSignature, 'root()');
  }
});
