import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compileSelectorList,
  evaluateStateCondition,
  NeedsStructuralContextError,
} from '../../tools/css-state-compiler/state-conditions.mjs';
import { parseSelector } from '../../tools/css-state-compiler/selector-ast.mjs';
import {
  createRng,
  createElement,
  appendChild,
  buildStateContext,
  generateRandomTree,
  flattenTree,
  oracleMatchesSelectorList,
} from './mini-dom-oracle.mjs';

test('祖先 class 状态翻转：.deck.editing .card.is-selected 命中/非命中与翻转正确', () => {
  const compiled = compileSelectorList('.deck.editing .card.is-selected');
  const ctx = {
    self: { tag: 'div', classes: ['card', 'is-selected'], attrs: {}, pseudoStates: {} },
    ancestors: [{ tag: 'section', classes: ['deck'], pseudoStates: {} }],
  };
  assert.equal(compiled.evaluate(ctx), false);

  ctx.ancestors[0].classes.push('editing');
  assert.equal(compiled.evaluate(ctx), true);
  assert.equal(evaluateStateCondition(compiled, ctx).matched, true);

  ctx.self.classes = ['card'];
  assert.equal(compiled.evaluate(ctx), false);

  ctx.self.classes = ['card', 'is-selected'];
  ctx.ancestors = [];
  const noAnc = compiled.evaluateDetailed(ctx);
  assert.equal(noAnc.matched, false);
  assert.equal(noAnc.uncertain, false);

  const partialAnc = compileSelectorList('.deck .card').evaluateDetailed({ self: { classes: ['card'] } });
  assert.equal(partialAnc.matched, false);
  assert.equal(partialAnc.uncertain, true);
});

test('selfMask / requiredClasses / attrChecks / pseudoRequirements 字段结构符合契约', () => {
  const compiled = compileSelectorList('button.card.is-selected[data-rarity="epic"]:not(.disabled):hover');
  assert.equal(compiled.conditions.length, 1);
  const cond = compiled.conditions[0];
  assert.equal(cond.selfMask.tag, 'button');
  assert.deepEqual(cond.requiredClasses, ['card', 'is-selected']);
  assert.deepEqual(cond.forbiddenClasses, ['disabled']);
  assert.equal(cond.attrChecks.length, 1);
  assert.deepEqual(cond.attrChecks[0].op, '=');
  assert.equal(cond.attrChecks[0].value, 'epic');
  assert.deepEqual(cond.pseudoRequirements, { hover: true });

  assert.equal(cond.evaluate({
    self: {
      tag: 'button',
      classes: ['card', 'is-selected'],
      attrs: new Map([['data-rarity', 'epic']]),
      pseudoStates: { hover: true },
    },
  }), true);

  assert.equal(cond.evaluate({
    self: {
      tag: 'button',
      classes: ['card', 'is-selected', 'disabled'],
      attrs: { 'data-rarity': 'epic' },
      pseudoStates: { hover: true },
    },
  }), false);
});

test('属性操作符与特殊字符值运行时精确匹配（含 Map 与 plain object）', () => {
  const cases = [
    ['[title="a>b,c"]', { title: 'a>b,c' }, true],
    ['[title="a>b,c"]', { title: 'a>b' }, false],
    ['[data-tags~="rare"]', { 'data-tags': 'epic rare common' }, true],
    ['[data-tags~="rare"]', { 'data-tags': 'rarely' }, false],
    ['[lang|="zh"]', { lang: 'zh-CN' }, true],
    ['[lang|="zh"]', { lang: 'zho' }, false],
    ['[href^="/games/"]', { href: '/games/a.html' }, true],
    ['[href$=".css"]', { href: 'ui/game.css' }, true],
    ['[href*="game"]', { href: 'ui/game.css' }, true],
    ['[hidden]', {}, false],
    ['[hidden]', { hidden: '' }, true],
  ];
  for (const [sel, attrs, expected] of cases) {
    const c = compileSelectorList(sel);
    assert.equal(c.evaluate({ self: { tag: 'div', classes: [], attrs, pseudoStates: {} } }), expected, sel);
    assert.equal(c.evaluate({ self: { tag: 'div', classes: [], attrs: new Map(Object.entries(attrs)), pseudoStates: {} } }), expected, `${sel} Map`);
  }
});

test(':is / :where / :not 组合逻辑、否定短路和嵌套内复杂选择器正确', () => {
  const c = compileSelectorList(':not(.disabled):is(.card, .pill)');
  assert.equal(c.evaluate({ self: { classes: ['card'], pseudoStates: {} } }), true);
  assert.equal(c.evaluate({ self: { classes: ['pill', 'disabled'], pseudoStates: {} } }), false);
  assert.equal(c.evaluate({ self: { classes: ['icon'], pseudoStates: {} } }), false);

  const complex = compileSelectorList(':not(.deck .card)');
  assert.equal(complex.evaluate({
    self: { classes: ['card'] },
    ancestors: [{ classes: ['deck'] }],
  }), false);
  assert.equal(complex.evaluate({
    self: { classes: ['card'] },
    ancestors: [{ classes: ['bag'] }],
  }), true);
});

test('伪状态映射：未注入的动态伪状态默认 false，disabled/checked/hover/active/focus 各键独立', () => {
  const hover = compileSelectorList('.card:hover');
  assert.equal(hover.evaluate({ self: { classes: ['card'] } }), false);
  assert.equal(hover.evaluate({ self: { classes: ['card'], pseudoStates: {} } }), false);
  assert.equal(hover.evaluate({ self: { classes: ['card'], pseudoStates: { hover: true } } }), true);

  const multi = compileSelectorList(':checked:enabled');
  assert.equal(multi.evaluate({ self: { pseudoStates: { checked: true, disabled: false } } }), true);
  assert.equal(multi.evaluate({ self: { pseudoStates: { checked: true, disabled: true } } }), false);

  const disabled = compileSelectorList(':disabled');
  assert.equal(disabled.evaluate({ self: { pseudoStates: {} } }), false);
  assert.equal(disabled.evaluate({ self: { pseudoStates: { disabled: true } } }), true);
});

test('结构伪类在提供 structural 时精确求值（含 :empty Level 3 文本非空语义）', () => {
  const nthOdd = compileSelectorList('li:nth-child(2n+1)');
  assert.equal(nthOdd.evaluate({ self: { tag: 'li' }, structural: { index: 1, siblingCount: 5 } }), true);
  assert.equal(nthOdd.evaluate({ self: { tag: 'li' }, structural: { index: 2, siblingCount: 5 } }), false);
  assert.equal(nthOdd.evaluate({ self: { tag: 'li' }, structural: { index: 5, siblingCount: 5 } }), true);

  const first = compileSelectorList('.item:first-child');
  assert.equal(first.evaluate({ self: { classes: ['item'] }, structural: { index: 1, siblingCount: 2 } }), true);
  assert.equal(first.evaluate({ self: { classes: ['item'] }, structural: { index: 2, siblingCount: 2 } }), false);

  const last = compileSelectorList('.item:last-child');
  assert.equal(last.evaluate({ self: { classes: ['item'] }, structural: { index: 2, siblingCount: 2 } }), true);
  assert.equal(last.evaluate({ self: { classes: ['item'] }, structural: { index: 1, siblingCount: 2 } }), false);

  const only = compileSelectorList(':only-child');
  assert.equal(only.evaluate({ self: {}, structural: { index: 1, siblingCount: 1 } }), true);
  assert.equal(only.evaluate({ self: {}, structural: { index: 1, siblingCount: 2 } }), false);

  const empty = compileSelectorList('.card:empty');
  assert.equal(empty.evaluate({ self: { classes: ['card'] }, structural: { hasChildren: false, hasText: false } }), true);
  assert.equal(empty.evaluate({ self: { classes: ['card'] }, structural: { hasChildren: false, hasText: true } }), false);
  assert.equal(empty.evaluate({ self: { classes: ['card'] }, structural: { hasChildren: true, hasText: false } }), false);

  // 部分信息下可确定判 false（有子元素或有文本），但不足以判 true 时返回 uncertain
  const partialEmpty = empty.evaluateDetailed({ self: { classes: ['card'] }, structural: { hasChildren: false } });
  assert.equal(partialEmpty.matched, false);
  assert.equal(partialEmpty.uncertain, true);
  assert.equal(empty.evaluate({ self: { classes: ['card'] }, structural: { hasChildren: true, hasText: false } }), false);
});

test('结构伪类未提供 structural 时标 uncertain: true、绝不瞎猜 true；可选抛 NeedsStructuralContextError 供 L2 降级', () => {
  const c = compileSelectorList('.card:nth-child(2)');
  const res = c.evaluateDetailed({ self: { classes: ['card'] } });
  assert.equal(res.matched, false);
  assert.equal(res.uncertain, true);
  assert.ok(res.reasons.includes('missing-structural'));

  const notFirst = compileSelectorList('.card:not(:first-child)');
  const res2 = notFirst.evaluateDetailed({ self: { classes: ['card'] } });
  assert.equal(res2.matched, false);
  assert.equal(res2.uncertain, true);

  assert.throws(
    () => c.evaluateDetailed({ self: { classes: ['card'] } }, { throwOnUncertainStructural: true }),
    (err) => err instanceof NeedsStructuralContextError && err.code === 'NEEDS_STRUCTURAL_CONTEXT',
  );
});

test('伪元素 ::before/::after 不要求真实子节点，与宿主条件分离并标记 targetPseudo', () => {
  const c = compileSelectorList('.card::before');
  const res = c.evaluateDetailed({ self: { tag: 'div', classes: ['card'] } });
  assert.equal(res.matched, true);
  assert.equal(res.targetPseudo, 'before');
  assert.deepEqual(c.pseudoElements, ['before']);
  assert.equal(c.conditions[0].targetPseudo, 'before');
  assert.equal(c.conditions[0].selfMask.tag, null);
  assert.deepEqual(c.conditions[0].requiredClasses, ['card']);

  const after = compileSelectorList('.deck .elixir-bar i::after');
  const resAfter = after.evaluateDetailed({
    self: { tag: 'i', classes: [] },
    ancestors: [{ tag: 'div', classes: ['elixir-bar'] }, { tag: 'div', classes: ['deck'] }],
  });
  assert.equal(resAfter.matched, true);
  assert.equal(resAfter.targetPseudo, 'after');

  const mixed = compileSelectorList('.card, .card::after');
  const r1 = mixed.evaluateDetailed({ self: { classes: ['card'] } });
  assert.equal(r1.matched, true);
  assert.equal(r1.targetPseudo, null, '无伪元素分支先命中时 targetPseudo 为 null');
  const onlyAfter = mixed.evaluateDetailed({ self: { classes: ['card'] } });
  assert.equal(onlyAfter.targetPseudo, null);
});

test('unsupported 分支保守策略：其余分支命中则 matched=true 且 uncertain=false，否则 uncertain=true', () => {
  const c = compileSelectorList('.card, .deck:has(.active)');
  assert.equal(c.unsupported.length, 1);
  assert.equal(c.unsupported[0].kind, 'has');

  const matchedRes = c.evaluateDetailed({ self: { classes: ['card'] } });
  assert.equal(matchedRes.matched, true);
  assert.equal(matchedRes.uncertain, false);
  assert.equal(c.evaluate({ self: { classes: ['card'] } }), true);

  const unmatchedRes = c.evaluateDetailed({ self: { classes: ['other'] } });
  assert.equal(unmatchedRes.matched, false);
  assert.equal(unmatchedRes.uncertain, true);

  const onlyHas = compileSelectorList('.deck:has(> .card)');
  assert.equal(onlyHas.conditions.length, 0);
  assert.equal(onlyHas.evaluate({ self: { classes: ['deck'] } }), false);
  assert.equal(onlyHas.evaluateDetailed({ self: { classes: ['deck'] } }).uncertain, true);

  const ofSel = compileSelectorList('li:nth-child(2 of .a)');
  assert.equal(ofSel.unsupported.length, 1);
  assert.equal(ofSel.evaluate({ self: { tag: 'li' } }), false);
  assert.equal(ofSel.evaluateDetailed({ self: { tag: 'li' } }).uncertain, true);
  assert.throws(() => compileSelectorList('.card:lang(zh)', { strict: true }), (err) => err.unsupported === true);
});

test('+ / ~ 兄弟组合器在提供 prevSiblings 时精确，未提供时标 uncertain 并标 l2Only', () => {
  const c = compileSelectorList('.list > li + li');
  assert.equal(c.conditions[0].l2Only, true);
  assert.equal(c.conditions[0].usesSiblingCombinator, true);

  const ctxMatch = {
    self: { tag: 'li', classes: [] },
    ancestors: [{ tag: 'ul', classes: ['list'] }],
    prevSiblings: [{ tag: 'li', classes: [] }],
  };
  assert.equal(c.evaluate(ctxMatch), true);

  const ctxNoPrev = { self: { tag: 'li', classes: [] }, ancestors: [{ tag: 'ul', classes: ['list'] }], prevSiblings: [] };
  assert.equal(c.evaluate(ctxNoPrev), false);

  const missingPrev = c.evaluateDetailed({ self: { tag: 'li', classes: [] }, ancestors: [{ classes: ['list'] }] });
  assert.equal(missingPrev.matched, false);
  assert.equal(missingPrev.uncertain, true);

  // 兄弟摘要携带 pseudoStates 时按真实伪状态判断；未注入时按 false（不读取兄弟节点名）
  const psib = compileSelectorList('.btn:hover + .btn');
  assert.equal(psib.evaluate({ self: { classes: ['btn'] }, prevSiblings: [{ classes: ['btn'], pseudoStates: { hover: true } }] }), true);
  assert.equal(psib.evaluate({ self: { classes: ['btn'] }, prevSiblings: [{ classes: ['btn'] }] }), false);
});

test('编译求值器与独立 mini-DOM 暴力匹配 oracle 在 1000+ 随机状态组合上 100% 一致', () => {
  const selectors = [
    '.card.is-selected',
    '.deck.editing .card.is-selected',
    '.list > li + li',
    ':not(.disabled):is(.card, .pill)',
    '[data-rarity="epic"]',
    '[title="a>b,c"]',
    'li:nth-child(2n+1)',
    'li:nth-last-child(2)',
    '.card:first-child',
    '.card:last-child',
    ':empty',
    '.card:empty',
    '.item:nth-child(3):not(.disabled)',
    'section .item > button:hover',
    '.card ~ .icon',
    '.card + .icon',
    '.card:not(.deck .card)',
    '.card:is(.deck .card, [data-rarity=epic])',
    'div > .item:nth-child(-n+2)',
    ':root',
    '.card::before',
    '.deck:hover .icon::after',
    '.card.disabled, .deck.editing .card',
    'li:not(:first-child):not(:last-child)',
    '.card > .icon + .pill',
    '.card .icon ~ .pill > span',
    ':not(.card, .item)',
    '.card:only-child',
    '.card:not(.is-selected, .disabled)',
    '.card:is(.card .icon, .pill:hover)',
    '.card:not(.deck > .card, .item + .icon)',
    ':is(.card, .pill) > :not(.disabled)',
    'ul > li:nth-child(odd)',
    '.item + .item',
    '[data-kind~=pill]',
    ':not([data-rarity=epic])',
    'li + li:nth-child(even)',
    ':is(.card, .pill):not(.disabled):hover',
  ];
  const compiled = selectors.map((s) => ({ s, c: compileSelectorList(s) }));

  // 场景 1：针对单棵包含目标上下文的真实 DOM 树，逐节点翻转祖先 class / 自身 class / 伪状态 1000 次
  const rng = createRng(20261224);
  const baseTree = createElement('div', { classes: ['deck'], attrs: { 'data-rarity': 'rare' } });
  const list = appendChild(baseTree, createElement('ul', { classes: ['list'] }));
  const li1 = appendChild(list, createElement('li', { classes: ['item'] }));
  const li2 = appendChild(list, createElement('li', { classes: ['card', 'item'], text: '' }));
  const card = appendChild(li2, createElement('div', { classes: ['card', 'pill'], attrs: { title: 'a>b,c', 'data-rarity': 'epic' } }));
  appendChild(card, createElement('span', { classes: ['icon'] }));

  let oracleComparisons = 0;
  for (let iter = 0; iter < 1000; iter += 1) {
    baseTree.classes = ['deck'];
    if (rng.chance(0.5)) baseTree.classes.push('editing');
    if (rng.chance(0.2)) baseTree.classes.push('hover');
    baseTree.pseudoStates = rng.chance(0.3) ? { hover: true } : {};

    li2.classes = rng.chance(0.5) ? ['card', 'item'] : ['item', 'disabled'];
    li2.text = rng.chance(0.5) ? '' : 'label';
    card.classes = rng.chance(0.5) ? ['card', 'is-selected'] : ['card'];
    card.attrs['data-rarity'] = rng.pick(['epic', 'rare']);
    card.pseudoStates = {
      hover: rng.chance(0.5),
      active: rng.chance(0.5),
      disabled: rng.chance(0.3),
    };

    const sampleNodes = [card, li1, li2, list, baseTree];
    const target = sampleNodes[rng.int(sampleNodes.length)];
    const selEntry = compiled[rng.int(compiled.length)];
    const ctx = buildStateContext(target);
    const detailed = selEntry.c.evaluateDetailed(ctx);
    const expected = oracleMatchesSelectorList(target, selEntry.s);
    assert.equal(detailed.matched, expected, `iter=${iter} selector=${selEntry.s} target=${target.tag}.${target.classes.join('.')}`);
    assert.equal(detailed.uncertain, false, `iter=${iter} selector=${selEntry.s} 不应 uncertain`);
    assert.equal(selEntry.c.evaluate(ctx), expected);
    oracleComparisons += 1;
  }

  // 场景 2：120 棵随机生成树 × 全节点选择器矩阵，累计 >100,000 次求值与暴力 oracle 完全一致
  let randomTreeComparisons = 0;
  for (let t = 0; t < 120; t += 1) {
    const root = generateRandomTree(rng, { maxDepth: 3 });
    const nodes = flattenTree(root);
    for (const node of nodes) {
      const ctx = buildStateContext(node);
      for (const { s, c } of compiled) {
        const detailed = c.evaluateDetailed(ctx);
        const expected = oracleMatchesSelectorList(node, s);
        assert.equal(detailed.matched, expected, `tree=${t} selector=${s}`);
        assert.equal(detailed.uncertain, false, `tree=${t} selector=${s}`);
        randomTreeComparisons += 1;
      }
    }
  }
  assert.ok(oracleComparisons >= 1000);
  assert.ok(randomTreeComparisons >= 1000, `随机树对拍次数 ${randomTreeComparisons} 应 ≥1000`);
});

test('兄弟组合器全组合在带完整 prevSiblings 摘要时与暴力 oracle 一致', () => {
  const rng = createRng(777);
  const selectors = ['.card + .icon', '.card ~ .icon', '.deck > .card + .pill', '.card ~ .pill > .icon'];
  const compiled = selectors.map((s) => ({ s, c: compileSelectorList(s) }));
  for (let t = 0; t < 120; t += 1) {
    const root = generateRandomTree(rng, { maxDepth: 3 });
    for (const node of flattenTree(root)) {
      const ctx = buildStateContext(node);
      for (const { s, c } of compiled) {
        const detailed = c.evaluateDetailed(ctx);
        assert.equal(detailed.matched, oracleMatchesSelectorList(node, s), `tree=${t} selector=${s}`);
        assert.equal(detailed.uncertain, false, `tree=${t} selector=${s} 不应 uncertain`);
      }
    }
  }
});
