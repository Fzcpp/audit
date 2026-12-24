import test from 'node:test';
import assert from 'node:assert/strict';

import {
  tokenizeHtmlFragment,
  parseSkeletonTree,
  analyzeSkeleton,
  staticClassesOf,
} from '../../tools/m0/skeleton.mjs';
import { scanProject } from '../../tools/m0/template-scanner.mjs';

test('HTML tokenizer 处理 void、单双引号属性、注释、自闭合与容错未闭合/错配标签', () => {
  const html = '<div class="outer" data-x=\'hello world\' disabled><!-- <b>comment</b> --><img src=x><br><br/><input value="a>b" type=\'text\'><svg><path d="M0 0"/></svg><span>hi</span></div><p>tail';
  const tokens = tokenizeHtmlFragment(html);
  assert.ok(tokens.some((t) => t.type === 'comment'), '注释被单独识别为 comment token');
  const tree = parseSkeletonTree(tokens);
  const res = analyzeSkeleton(html);

  assert.equal(res.elementCount, 9, 'div,img,br,br,input,svg,path,span,p 共 9 个元素（注释内 b 不计）');
  const rootChildren = tree.children.filter((n) => n.tag !== '#text');
  assert.equal(rootChildren.length, 2);
  assert.equal(rootChildren[0].tag, 'div');
  const divKids = rootChildren[0].children.filter((n) => n.tag !== '#text').map((n) => n.tag);
  assert.deepEqual(divKids, ['img', 'br', 'br', 'input', 'svg', 'span']);

  const inputNode = rootChildren[0].children.find((n) => n.tag === 'input');
  const valAttr = inputNode.attrs.find((a) => a.nameLower === 'value');
  assert.equal(valAttr.value, 'a>b', '双引号内含 > 的属性值完整保留');
  const dataAttr = rootChildren[0].attrs.find((a) => a.nameLower === 'data-x');
  assert.equal(dataAttr.value, 'hello world');

  const weird = analyzeSkeleton('<div><span></div></not-open><p a="1"');
  assert.ok(weird.elementCount >= 2, '错配闭合与未闭合标签不抛异常');
  const rawTags = analyzeSkeleton('<style>.a > .b { color: red }</style><script>if (a < b) x()</script><b>x</b>');
  assert.equal(rawTags.elementRecords.filter((r) => r.tag === 'b').length, 1, 'style/script 内 < 不被当标签');
});

test('tagShapeKey 与 componentShapeKey 区分皇战手牌 vs 收藏卡子类差异', () => {
  const collection = analyzeSkeleton({
    rawSkeletonText: '<span class="rarity rarity-common">普通</span><span class="name">__M0_EXPR_0__</span>',
    exprs: [{ index: 0, expr: 'c.name', context: 'text' }],
  });
  const hand = analyzeSkeleton({
    rawSkeletonText: '<span class="key">__M0_EXPR_0__</span><span class="name">__M0_EXPR_1__</span>',
    exprs: [
      { index: 0, expr: 'i', context: 'text' },
      { index: 1, expr: 'c.name', context: 'text' },
    ],
  });

  assert.equal(collection.tagShapeKey, hand.tagShapeKey, '纯 tag 骨架把 rarity 和 key 两种卡混为一类（虚高来源）');
  assert.notEqual(collection.componentShapeKey, hand.componentShapeKey, 'componentShapeKey 区分静态类差异');
  assert.ok(collection.componentShapeSignature.includes('span.rarity.rarity-common'));
  assert.ok(hand.componentShapeSignature.includes('span.key'));
  assert.match(collection.componentShapeKey, /^cs_[0-9a-f]{16}$/);
});

test('componentShapeKey 排除动态 ClassSlot 值、保留 card/rarity-common，静态类集合排序且层级参与', () => {
  const s1 = analyzeSkeleton('<button class="card rarity-common"><span class="name">__M0_EXPR_0__</span></button>');
  const s2 = analyzeSkeleton('<button class="rarity-common card"><span class="name">__M0_EXPR_1__</span></button>');
  assert.equal(s1.componentShapeKey, s2.componentShapeKey, 'class 顺序不同但静态类集合相同 -> 同形态');
  assert.ok(s1.componentShapeSignature.includes('button.card.rarity-common'));
  assert.deepEqual(staticClassesOf(s1.tree.children[0]), ['card', 'rarity-common']);

  const dyn = analyzeSkeleton({
    rawSkeletonText: '<button class="card rarity-__M0_EXPR_0__"><span class="name">__M0_EXPR_1__</span></button>',
    exprs: [
      { index: 0, expr: 'card.rarity', context: 'attr-class' },
      { index: 1, expr: 'card.name', context: 'text' },
    ],
  });
  assert.ok(dyn.componentShapeSignature.includes('button.card('), '保留静态类 card');
  assert.ok(!dyn.componentShapeSignature.includes('rarity-'), '排除含占位的动态 rarity- 类 token');
  assert.equal(dyn.slots.ClassSlot, 1);

  const h1 = analyzeSkeleton('<div class="a"><span class="b"></span></div>');
  const h2 = analyzeSkeleton('<div class="b"><span class="a"></span></div>');
  assert.equal(h1.tagShapeKey, h2.tagShapeKey);
  assert.notEqual(h1.componentShapeKey, h2.componentShapeKey, '层级归属不同则形态键不同');

  const exprDiff1 = analyzeSkeleton({ rawSkeletonText: '<div title="__M0_EXPR_0__">__M0_EXPR_1__</div>', exprs: [
    { index: 0, expr: 'a.title', context: 'attr-other' },
    { index: 1, expr: 'a.text', context: 'text' },
  ] });
  const exprDiff2 = analyzeSkeleton({ rawSkeletonText: '<div title="__M0_EXPR_0__">__M0_EXPR_1__</div>', exprs: [
    { index: 0, expr: 'b.other', context: 'attr-other' },
    { index: 1, expr: 'b.label', context: 'text' },
  ] });
  assert.equal(exprDiff1.componentShapeKey, exprDiff2.componentShapeKey, '插值 expr 字符串不同但骨架相同仍同形态');
});

test('五种槽位按位置与上下文统计准确', () => {
  const raw = `<div class="btn __M0_EXPR_0__" style="color:__M0_EXPR_1__" src="__M0_EXPR_2__" data-x="__M0_EXPR_3__" __M0_EXPR_4__><span>__M0_EXPR_5__</span>__M0_EXPR_6__</div>`;
  const exprs = [
    { index: 0, expr: 'cls', context: 'attr-class' },
    { index: 1, expr: 'col', context: 'attr-style' },
    { index: 2, expr: 'srcUrl', context: 'attr-src' },
    { index: 3, expr: 'k', context: 'attr-other' },
    { index: 4, expr: 'attrs', context: 'attr-other' },
    { index: 5, expr: 'label', context: 'text' },
    { index: 6, expr: 'rows', context: 'fragment' },
  ];
  const r = analyzeSkeleton({ rawSkeletonText: raw, exprs });
  assert.deepEqual(r.slots, {
    TextSlot: 1,
    AttrSlot: 3,
    ClassSlot: 1,
    StyleSlot: 1,
    FragmentSlot: 1,
  });
  assert.equal(r.slotTotal, 7);
  assert.equal(r.elementCount, 2);
});

test('分化字段静态证据：数组元素字面值与三元分支字面值被提取', () => {
  const src = [
    'const ITEMS = [{ name: "甲" }, { name: "乙" }, { name: "丙" }];',
    'box.innerHTML = ITEMS.map(item => `<div class="row"><span>${item.name}</span><i>${on ? "开" : "关"}</i></div>`).join("");',
  ].join('\n');
  const res = scanProject([{ file: 'src/v.ts', source: src }]);
  const rowFrag = res.fragments.find((f) => f.rawSkeletonText.includes('class="row"'));
  assert.ok(rowFrag);
  const sk = analyzeSkeleton(rowFrag);
  const nameEv = sk.variationEvidence.find((v) => v.expr === 'item.name');
  assert.ok(nameEv, '有 item.name 的分化证据');
  assert.equal(nameEv.arrayElementVariation.length, 1);
  assert.deepEqual(nameEv.arrayElementVariation[0].sampleValues, ['甲', '乙', '丙']);
  assert.equal(nameEv.arrayElementVariation[0].distinctValueCount, 3);

  const ternaryEv = sk.variationEvidence.find((v) => v.expr.includes('on ?'));
  assert.ok(ternaryEv);
  assert.ok(ternaryEv.branchOrInlineLiterals.includes('开') && ternaryEv.branchOrInlineLiterals.includes('关'));
});
