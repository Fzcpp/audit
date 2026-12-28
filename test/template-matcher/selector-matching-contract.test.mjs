import test from 'node:test';
import assert from 'node:assert/strict';

import { createTemplateSelector } from '../../src/template-matcher/selector.mjs';
import { computeBaseShapeKeys, computeShapeKeys } from '../../src/template-matcher/shape-key.mjs';

/**
 * Contract tests for the template selector's matching rules.
 *
 * The selector is not a CSS selector engine: a registry entry matches an
 * element through three tiers (exactComponent > exactTemplate >
 * componentVariant), and every tier is gated by the same tag consistency
 * rules. Class identity is part of the component shape key (non-state
 * classes must match exactly); "state" classes (is-*, rarity-*, numeric,
 * and the DEFAULT_STATE_CLASSES set) are stripped for the base shape key,
 * so an element differing from the entry only by state classes matches via
 * componentVariant, while an element missing a required non-state class
 * does not match at all. Attributes other than `class` never participate.
 * Structure is an exact tree: descendants do not match ancestors' entries
 * and extra intermediate elements do not match.
 */

const numKeys = computeShapeKeys('<span class="num">1</span>');
const numEl = { tagName: 'span', html: '<span class="num">1</span>' };

function numEntry(extra = {}) {
  return {
    templateId: 'num-entry',
    templateSourceId: 'src/num.ts:1:1',
    componentShapeKey: numKeys.componentShapeKey,
    tagShapeKey: numKeys.tagShapeKey,
    variantKeys: ['default'],
    ...extra,
  };
}

const UNMATCHED = { matched: false, tier: 3, fallbackReason: 'no-template-match' };

test('正向：tag 精确命中（html 与描述符等价、大小写不敏感）', () => {
  const sel = createTemplateSelector({ registryEntries: [numEntry()] });
  const byHtml = sel.matchElement(numEl);
  assert.equal(byHtml.matched, true);
  assert.equal(byHtml.matchTier, 'exactComponent');
  assert.equal(byHtml.templateId, 'num-entry');

  const byDesc = sel.matchElement({ tagName: 'SPAN', classes: ['num'], children: [] });
  assert.equal(byDesc.matched, true);
  assert.equal(byDesc.matchTier, 'exactComponent');

  const byTagAlias = sel.matchElement({ tag: 'span', html: '<span class="num">1</span>' });
  assert.equal(byTagAlias.matched, true, 'elInfo.tag 与 tagName 等价');
});

test('负向：tag 不一致不误配（el tagName 与 entry tagShapeKey 根标签冲突）', () => {
  const sel = createTemplateSelector({ registryEntries: [numEntry()] });
  assert.deepEqual(
    sel.matchElement({ tagName: 'div', html: '<span class="num">1</span>' }),
    UNMATCHED,
  );
  assert.deepEqual(
    sel.matchElement({ tagName: 'div', componentShapeKey: numKeys.componentShapeKey }),
    UNMATCHED,
    '仅 componentShapeKey 相同但根 tag 不一致不得命中 exactComponent',
  );
});

test('负向：缺少必需非状态 class 不命中；多余非状态 class 不命中', () => {
  const sel = createTemplateSelector({ registryEntries: [numEntry()] });
  assert.deepEqual(sel.matchElement({ html: '<span>1</span>' }), UNMATCHED, '缺 class=num');
  assert.deepEqual(
    sel.matchElement({ tagName: 'span', classes: ['other'], children: [] }),
    UNMATCHED,
    'class 不是 num',
  );
  assert.deepEqual(
    sel.matchElement({ tagName: 'span', classes: ['num', 'extra'], children: [] }),
    UNMATCHED,
    '多余非状态 class=extra 改变 component shape',
  );
});

test('正向：class 顺序与重复不影响命中；非 class 属性完全不参与匹配', () => {
  const sel = createTemplateSelector({ registryEntries: [numEntry()] });
  assert.equal(
    sel.matchElement({ tagName: 'span', classes: ['num', 'num'], children: [] }).matched,
    true,
    '重复 class 去重后与 entry 一致',
  );
  assert.equal(
    sel.matchElement({ html: '<span class="num" data-id="9" id="x" title="t">1</span>' }).matched,
    true,
    'data-*/id/title 属性差异不改变裁决',
  );
  assert.equal(
    sel.matchElement({ html: '<span CLASS="num">1</span>' }).matched,
    true,
    '属性名大小写不敏感',
  );

  const imgKeys = computeShapeKeys('<img src="a.png">');
  const imgSel = createTemplateSelector({
    registryEntries: [{
      templateId: 'img-entry',
      templateSourceId: 'src/img.ts:1:1',
      componentShapeKey: imgKeys.componentShapeKey,
      tagShapeKey: imgKeys.tagShapeKey,
      variantKeys: ['default'],
    }],
  });
  assert.equal(
    imgSel.matchElement({ html: '<img src="other.png" alt="z">' }).matched,
    true,
    'img 的 src/alt 差异不改变 component shape',
  );
});

test('状态 class：仅状态类差异走 componentVariant；entry 声明的状态类缺失时不降级命中', () => {
  const activeHtml = '<div class="box is-active"><b>1</b></div>';
  const plainHtml = '<div class="box"><b>1</b></div>';
  const baseKeys = computeBaseShapeKeys(activeHtml);
  const activeKeys = computeShapeKeys(activeHtml);
  assert.equal(
    baseKeys.componentShapeKey,
    computeShapeKeys(plainHtml).componentShapeKey,
    '前提：is-active 为状态类，base 与 plain 的 strict key 一致',
  );

  // entry 为 plain 基底，元素带状态类 -> componentVariant
  const plainSel = createTemplateSelector({
    registryEntries: [{
      templateId: 'box-entry',
      templateSourceId: 'src/box.ts:1:1',
      componentShapeKey: baseKeys.componentShapeKey,
      tagShapeKey: activeKeys.tagShapeKey,
      variantKeys: ['default'],
    }],
  });
  const stateHit = plainSel.matchElement({ html: activeHtml });
  assert.equal(stateHit.matched, true);
  assert.equal(stateHit.matchTier, 'componentVariant');
  assert.equal(stateHit.templateId, 'box-entry');

  // entry 本身带状态类，元素不带 -> 不得命中（非对称：状态类是 entry 的必需部分）
  const activeSel = createTemplateSelector({
    registryEntries: [{
      templateId: 'active-box-entry',
      templateSourceId: 'src/box-active.ts:1:1',
      componentShapeKey: activeKeys.componentShapeKey,
      tagShapeKey: activeKeys.tagShapeKey,
      variantKeys: ['default'],
    }],
  });
  assert.deepEqual(
    activeSel.matchElement({ html: plainHtml }),
    UNMATCHED,
    '元素缺失 entry 声明的 is-active 状态类不得降级命中',
  );
  assert.equal(activeSel.matchElement({ html: activeHtml }).matchTier, 'exactComponent');
});

test('复合结构（祖先-后代）：整棵子树精确匹配，后代单独出现或插入中间层均不命中', () => {
  const nestedHtml = '<div class="wrap"><span class="num">1</span></div>';
  const nestedKeys = computeShapeKeys(nestedHtml);
  const nestedSel = createTemplateSelector({
    registryEntries: [{
      templateId: 'nested-entry',
      templateSourceId: 'src/nested.ts:1:1',
      componentShapeKey: nestedKeys.componentShapeKey,
      tagShapeKey: nestedKeys.tagShapeKey,
      variantKeys: ['default'],
    }],
  });
  assert.equal(nestedSel.matchElement({ html: nestedHtml }).matchTier, 'exactComponent');
  assert.deepEqual(
    nestedSel.matchElement({ html: '<span class="num">1</span>' }),
    UNMATCHED,
    '只有后代 span.num、没有 div.wrap 祖先时不得命中整棵子树 entry',
  );
  assert.deepEqual(
    nestedSel.matchElement({ html: '<div class="wrap"><p><span class="num">1</span></p></div>' }),
    UNMATCHED,
    '插入中间层 p 后结构不同，不命中',
  );
  assert.deepEqual(
    nestedSel.matchElement({ html: '<div class="other"><span class="num">1</span></div>' }),
    UNMATCHED,
    '祖先 class 不同不命中',
  );

  // 反向：扁平 entry 不得被嵌套元素误配
  const flatSel = createTemplateSelector({ registryEntries: [numEntry()] });
  assert.deepEqual(
    flatSel.matchElement({ html: '<div><span class="num">1</span></div>' }),
    UNMATCHED,
    'span.num 被 div 包裹后不得命中扁平 span entry',
  );
});

test('子元素顺序敏感：调换子元素顺序不命中', () => {
  const keys = computeShapeKeys('<div class="card"><span class="name">x</span><b>y</b></div>');
  const sel = createTemplateSelector({
    registryEntries: [{
      templateId: 'card-entry',
      templateSourceId: 'src/card.ts:1:1',
      componentShapeKey: keys.componentShapeKey,
      tagShapeKey: keys.tagShapeKey,
      variantKeys: ['default'],
    }],
  });
  assert.equal(
    sel.matchElement({ html: '<div class="card"><span class="name">x</span><b>y</b></div>' }).matched,
    true,
  );
  assert.deepEqual(
    sel.matchElement({ html: '<div class="card"><b>y</b><span class="name">x</span></div>' }),
    UNMATCHED,
    'span 与 b 顺序调换后不得命中',
  );
});

test('三级优先级：exactComponent > exactTemplate > componentVariant', () => {
  const targetHtml = '<span class="cost">5</span><b>3</b>';
  const shape = computeShapeKeys(targetHtml);
  const exactEntry = {
    templateId: 'exact-entry',
    templateSourceId: 'src/main.ts:303:21',
    componentShapeKey: shape.componentShapeKey,
    tagShapeKey: shape.tagShapeKey,
    variantKeys: ['v1'],
  };
  const templateEntry = {
    ...exactEntry,
    templateId: 'template-entry',
    componentShapeKey: 'cs_ffffffffffffffff',
    variantKeys: ['v1'],
  };
  const variantEntry = {
    ...exactEntry,
    templateId: 'variant-entry',
    templateSourceId: 'src/other.ts:1:1',
    variantKeys: ['default'],
    allowedVariants: ['default', 'v2'],
  };
  const stateHtml = '<span class="cost is-active">5</span><b>3</b>';

  const all = createTemplateSelector({ registryEntries: [variantEntry, templateEntry, exactEntry] });
  const r1 = all.matchElement(
    { hostTagName: 'div', html: targetHtml },
    { context: { templateSourceId: 'src/main.ts:303:21', variantKey: 'v1' } },
  );
  assert.equal(r1.matchTier, 'exactComponent');
  assert.equal(r1.templateId, 'exact-entry');

  const noExact = createTemplateSelector({ registryEntries: [variantEntry, templateEntry] });
  const r2 = noExact.matchElement(
    { hostTagName: 'div', html: targetHtml },
    { context: { templateSourceId: 'src/main.ts:303:21', variantKey: 'v1' } },
  );
  assert.equal(r2.matchTier, 'exactTemplate', '无 exact 时 exactTemplate 优先于 componentVariant');
  assert.equal(r2.templateId, 'template-entry');
  assert.equal(r2.variantKey, 'v1');

  const r3 = noExact.matchElement(
    { hostTagName: 'div', html: stateHtml },
    { context: { variantKey: 'v2' } },
  );
  assert.equal(r3.matchTier, 'componentVariant');
  assert.equal(r3.templateId, 'variant-entry');
});

test('同 tier 多个候选：优先 templateSourceId 指定的来源，否则按 templateId 确定性裁决（与注册顺序无关）', () => {
  const mk = (id, sourceId) => ({
    templateId: id,
    templateSourceId: sourceId || ('src/' + id + '.ts:1:1'),
    componentShapeKey: numKeys.componentShapeKey,
    tagShapeKey: numKeys.tagShapeKey,
    variantKeys: ['default'],
  });

  const fwd = createTemplateSelector({ registryEntries: [mk('aaa-entry'), mk('bbb-entry')] }).matchElement(numEl);
  const rev = createTemplateSelector({ registryEntries: [mk('bbb-entry'), mk('aaa-entry')] }).matchElement(numEl);
  assert.equal(fwd.templateId, 'aaa-entry');
  assert.equal(rev.templateId, fwd.templateId, '同分裁决不得随注册顺序翻转');

  const wanted = createTemplateSelector({
    registryEntries: [mk('aaa-entry'), mk('zzz-entry', 'src/wanted.ts:1:1')],
  }).matchElement(numEl, { context: { templateSourceId: 'src/wanted.ts:1:1' } });
  assert.equal(wanted.templateId, 'zzz-entry', '请求来源优先于 templateId 排序');
});

test('variantKey：请求变体必须在 entry.variantKeys 内；缺省时取 default', () => {
  const sel = createTemplateSelector({
    registryEntries: [numEntry({ variantKeys: ['zzz', 'default'] })],
  });
  assert.equal(sel.matchElement(numEl).variantKey, 'default');
  assert.equal(sel.matchElement(numEl, { context: { variantKey: 'zzz' } }).variantKey, 'zzz');
  assert.deepEqual(
    sel.matchElement(numEl, { context: { variantKey: 'nope' } }),
    UNMATCHED,
    '未声明的 variantKey 不得命中',
  );
  // elInfo.variantKey 与 context.variantKey 等价
  assert.equal(sel.matchElement({ ...numEl, variantKey: 'zzz' }).variantKey, 'zzz');
  assert.deepEqual(sel.matchElement({ ...numEl, variantKey: 'nope' }), UNMATCHED);
});

test('父级约束 parentTagName / requiredParentTagName：三级一致，大小写不敏感，缺失父级视为不一致', () => {
  const entry = {
    templateId: 'child-entry',
    templateSourceId: 'src/child.ts:1:1',
    componentShapeKey: numKeys.componentShapeKey,
    tagShapeKey: numKeys.tagShapeKey,
    parentTagName: 'div',
    variantKeys: ['default'],
  };
  const sel = createTemplateSelector({ registryEntries: [entry] });
  assert.equal(
    sel.matchElement({ tagName: 'span', html: numEl.html, parentTagName: 'div' }).matched,
    true,
  );
  assert.equal(
    sel.matchElement({ tagName: 'span', html: numEl.html, parentTagName: 'DIV' }).matched,
    true,
    '父级标签大小写不敏感',
  );
  assert.deepEqual(
    sel.matchElement({ tagName: 'span', html: numEl.html, parentTagName: 'section' }),
    UNMATCHED,
  );
  assert.deepEqual(
    sel.matchElement({ tagName: 'span', html: numEl.html }),
    UNMATCHED,
    'entry 要求父级 div 而元素未提供父级信息时不得命中',
  );
  assert.equal(
    sel.matchElement({ tagName: 'span', html: numEl.html, context: { parentTagName: 'div' } }).matched,
    true,
    '父级也可由 elInfo.context.parentTagName 提供',
  );

  // requiredParentTagName 别名（exact 层）
  const aliasSel = createTemplateSelector({
    registryEntries: [{ ...entry, templateId: 'child2-entry', parentTagName: undefined, requiredParentTagName: 'div' }],
  });
  assert.equal(
    aliasSel.matchElement({ tagName: 'span', html: numEl.html, parentTagName: 'div' }).matched,
    true,
  );
  assert.deepEqual(
    aliasSel.matchElement({ tagName: 'span', html: numEl.html, parentTagName: 'ul' }),
    UNMATCHED,
  );

  // componentVariant 层同样受父级约束
  const activeHtml = '<div class="box is-active"><b>1</b></div>';
  const baseKeys = computeBaseShapeKeys(activeHtml);
  const variantSel = createTemplateSelector({
    registryEntries: [{
      templateId: 'pv-entry',
      templateSourceId: 'src/pv.ts:1:1',
      componentShapeKey: baseKeys.componentShapeKey,
      tagShapeKey: computeShapeKeys(activeHtml).tagShapeKey,
      parentTagName: 'div',
      variantKeys: ['default'],
    }],
  });
  assert.equal(variantSel.matchElement({ html: activeHtml, parentTagName: 'div' }).matchTier, 'componentVariant');
  assert.deepEqual(
    variantSel.matchElement({ html: activeHtml, parentTagName: 'section' }),
    UNMATCHED,
    'componentVariant 不得绕过父级约束',
  );
  assert.deepEqual(
    variantSel.matchElement({ html: activeHtml }),
    UNMATCHED,
    'componentVariant 缺失父级信息时不得命中',
  );
});

test('宿主约束 hostTagName：三级一致；componentVariant 层宿主独占 elInfo.tag 别名回退（判别性）', () => {
  const entry = {
    templateId: 'host-entry',
    templateSourceId: 'src/host.ts:1:1',
    componentShapeKey: numKeys.componentShapeKey,
    tagShapeKey: numKeys.tagShapeKey,
    hostTagName: 'button',
    variantKeys: ['default'],
  };
  const sel = createTemplateSelector({ registryEntries: [entry] });
  assert.equal(sel.matchElement({ hostTagName: 'button', html: numEl.html }).matchTier, 'exactComponent');
  assert.deepEqual(
    sel.matchElement({ tag: 'button', html: numEl.html }),
    UNMATCHED,
    'tag 别名是元素的根标签，不是宿主标签：与 entry.tagShapeKey 根标签冲突时不命中（exact 层）',
  );
  assert.deepEqual(sel.matchElement({ hostTagName: 'a', html: numEl.html }), UNMATCHED);

  // exactTemplate 层（host-only 元素）
  const templateSel = createTemplateSelector({
    registryEntries: [{
      templateId: 'hx-entry',
      templateSourceId: 'src/hx.ts:1:1',
      componentShapeKey: 'cs_ffffffffffffffff',
      hostTagName: 'button',
      variantKeys: ['default'],
    }],
  });
  const ctx = { context: { templateSourceId: 'src/hx.ts:1:1', variantKey: 'default' } };
  assert.equal(templateSel.matchElement({ hostTagName: 'button' }, ctx).matchTier, 'exactTemplate');
  assert.deepEqual(
    templateSel.matchElement({ hostTagName: 'a' }, ctx),
    UNMATCHED,
    'exactTemplate 不得绕过宿主约束',
  );

  // componentVariant 层（已声明 tagShapeKey 时）：elInfo.tag 是元素根标签，须先过
  // tagShapeKey 根标签门；与 host 门的先后不改变结论（tag=button 冲突由根门拒绝）。
  const activeHtml = '<div class="box is-active"><b>1</b></div>';
  const baseKeys = computeBaseShapeKeys(activeHtml);
  const variantSel = createTemplateSelector({
    registryEntries: [{
      templateId: 'hv-entry',
      templateSourceId: 'src/hv.ts:1:1',
      componentShapeKey: baseKeys.componentShapeKey,
      tagShapeKey: computeShapeKeys(activeHtml).tagShapeKey,
      hostTagName: 'button',
      variantKeys: ['default'],
    }],
  });
  assert.equal(variantSel.matchElement({ hostTagName: 'button', html: activeHtml }).matchTier, 'componentVariant');
  assert.deepEqual(
    variantSel.matchElement({ tag: 'button', html: activeHtml }),
    UNMATCHED,
    'tag 别名是元素根标签而非宿主标签：与 entry.tagShapeKey 根标签冲突时不命中（componentVariant 层）',
  );
  assert.equal(
    variantSel.matchElement({ hostTagName: 'button', tag: 'div', html: activeHtml }).matchTier,
    'componentVariant',
    'hostTagName 给出宿主、tag 给出根标签（与 tagShapeKey 一致）时命中',
  );
  assert.deepEqual(variantSel.matchElement({ hostTagName: 'a', html: activeHtml }), UNMATCHED);

  // 判别性覆盖（round-1 review p2）：entry 不声明 tagShapeKey 根标签门，宿主约束仅由
  // hostTagName 声明；且元素携带的根标签信息与之相容。命中经纯状态差
  // （isPureStateDiff：entry 基准形状 cs_deef… 与元素 base 一致、strict 不同）走
  // componentVariant 层。此处 elInfo.tag 是唯一宿主承载者：tagShapeCompatibleForVariant
  // 的 host 读取 `hostTagName || tagName || tag` 中 elInfo.tag 回退是承重的——删去它
  // （只读 hostTagName || tagName），宿主读为 null ≠ button，正例立即转红。
  // 注：exactComponent 因严格形状不同走不通、无 templateSourceId 请求走不通
  // exactTemplate，故只能在 variant 层以该回退命中（结构上与 isTagConsistent 等价的
  // harmless parity，但带可观察的判别面）。
  const hvHtml = '<div class="box is-active"><b>1</b></div>';
  const hvBase = computeBaseShapeKeys(hvHtml);
  const hvSel = createTemplateSelector({
    registryEntries: [{
      templateId: 'hv-alias-entry',
      templateSourceId: 'src/hv-alias.ts:1:1',
      componentShapeKey: hvBase.componentShapeKey,
      // tagShapeKey 故意缺省：无根标签门，host 门只认 elInfo.tag（唯一宿主承载者）
      hostTagName: 'button',
      variantKeys: ['default'],
    }],
  });
  assert.equal(
    hvSel.matchElement({ tag: 'button', html: hvHtml }).matchTier,
    'componentVariant',
    '无 tagShapeKey 时 elInfo.tag 承载宿主：host 门回退到 elInfo.tag 使 variant 层命中',
  );
  assert.deepEqual(
    hvSel.matchElement({ tag: 'div', html: hvHtml }),
    UNMATCHED,
    'tag 宿主与 entry.hostTagName 不一致时不得经 variant 层命中',
  );
});

test('根标签约束：entry.tagName 大小写不敏感；elInfo.tag 别名不得被 tagShapeKey 根标签检查误杀', () => {
  const caseSel = createTemplateSelector({
    registryEntries: [numEntry({ templateId: 'case-entry', tagName: 'SPAN' })],
  });
  assert.equal(caseSel.matchElement(numEl).matched, true);
  assert.deepEqual(
    caseSel.matchElement({ tagName: 'div', html: numEl.html }),
    UNMATCHED,
  );

  // 多根 fragment + componentVariant：entry.tagName=div，元素仅经 tag 别名给出根标签
  const fragHtml = '<div class="box is-active"><b>1</b></div><i>2</i>';
  const fragBase = computeBaseShapeKeys(fragHtml);
  const tagSel = createTemplateSelector({
    registryEntries: [{
      templateId: 'tag-entry',
      templateSourceId: 'src/tag.ts:1:1',
      componentShapeKey: fragBase.componentShapeKey,
      tagShapeKey: computeShapeKeys(fragHtml).tagShapeKey,
      tagName: 'div',
      variantKeys: ['default'],
    }],
  });
  assert.equal(tagSel.matchElement({ tagName: 'div', html: fragHtml }).matchTier, 'componentVariant');
  assert.equal(
    tagSel.matchElement({ tag: 'div', html: fragHtml }).matchTier,
    'componentVariant',
    'tag 别名给出的根标签应满足 entry.tagName（componentVariant 层）',
  );
  assert.deepEqual(tagSel.matchElement({ tag: 'section', html: fragHtml }), UNMATCHED);
});

test('host-only 元素：无 templateSourceId 请求不命中；指定来源时按来源命中', () => {
  const sel = createTemplateSelector({
    registryEntries: [{
      templateId: 'ho-entry',
      templateSourceId: 'src/ho.ts:1:1',
      componentShapeKey: 'cs_ffffffffffffffff',
      tagShapeKey: 'root(section())',
      variantKeys: ['default'],
    }],
  });
  assert.deepEqual(sel.matchElement({ hostTagName: 'section' }), UNMATCHED);
  const hit = sel.matchElement(
    { hostTagName: 'section' },
    { context: { templateSourceId: 'src/ho.ts:1:1', variantKey: 'default' } },
  );
  assert.equal(hit.matched, true);
  assert.equal(hit.matchTier, 'exactTemplate');
});

test('空/非法元素统一未命中且不抛错', () => {
  const sel = createTemplateSelector({ registryEntries: [numEntry()] });
  for (const input of [null, undefined, {}, { html: '' }, { html: '   ' }, 'str', 42]) {
    assert.deepEqual(sel.matchElement(input), UNMATCHED);
  }
});
