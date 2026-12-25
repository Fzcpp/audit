import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createTemplateSelector } from '../../src/template-matcher/selector.mjs';
import { computeShapeKeys, shapeKeysFromSignature } from '../../src/template-matcher/shape-key.mjs';

const auditRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function readJsonLf(relPath) {
  return JSON.parse(fs.readFileSync(path.join(auditRoot, relPath), 'utf8').replace(/\r\n?/g, '\n'));
}

const m0aResults = readJsonLf('reports/m0a/m0a-results.json');
const m0bClash = readJsonLf('reports/m0b/runtime-clash-royale.json');
const m0bBoxhead = readJsonLf('reports/m0b/runtime-boxhead.json');

const CR_TEMPLATES = m0aResults.games.find((g) => g.id === 'clash-royale').topTemplates;
const BY_ID = new Map(CR_TEMPLATES.map((t) => [t.templateSourceId, t]));

function entryFromM0a(templateSourceId, extra = {}) {
  const t = BY_ID.get(templateSourceId);
  assert.ok(t, `M0a template ${templateSourceId} exists`);
  return {
    templateId: t.templateSourceId,
    templateSourceId: t.templateSourceId,
    componentShapeKey: t.componentShapeKey,
    componentShapeSignature: t.componentShapeSignature,
    tagShapeKey: t.tagShapeKey,
    variantKeys: ['default'],
    intrinsicWidthIsolation: false,
    supportedSlotTypes: ['text'],
    ...extra,
  };
}

const HAND_INNER_HTML = '<span class="cost">3</span><span class="art"><img src="knight.png"></span><span class="lvl">1</span><span class="name">骑士</span><span class="key">1</span>';
const COLLECTION_INNER_HTML = '<span class="cost">3</span><span class="rarity">普通</span><span class="art"><img src="knight.png"></span><span class="lvl">1</span><span class="name">骑士</span>';

test('三级路由优先级精确：exactComponent > exactTemplate > componentVariant > 未命中 L3', () => {
  const targetHtml = '<span class="cost">5</span><b>3</b>';
  const shape = computeShapeKeys(targetHtml);

  const eExact = entryFromM0a('src/main.ts:303:21', {
    templateId: 'exact-entry',
    templateSourceId: 'src/main.ts:303:21',
    componentShapeKey: shape.componentShapeKey,
    componentShapeSignature: shape.componentShapeSignature,
    tagShapeKey: shape.tagShapeKey,
    variantKeys: ['v1'],
  });
  const eTemplate = {
    ...eExact,
    templateId: 'template-entry',
    componentShapeKey: 'cs_ffffffffffffffff',
    variantKeys: ['v1'],
  };
  const stateHtml = '<span class="cost is-active">5</span><b>3</b>';
  const eVariant = {
    ...eExact,
    templateId: 'variant-entry',
    templateSourceId: 'src/other.ts:1:1',
    componentShapeKey: shape.componentShapeKey,
    variantKeys: ['default'],
    allowedVariants: ['default', 'v2'],
  };

  const selector = createTemplateSelector({ registryEntries: [eVariant, eTemplate, eExact] });
  const r1 = selector.matchElement(
    { hostTagName: 'div', className: 'host', html: targetHtml, templateSourceId: 'src/main.ts:303:21', variantKey: 'v1' },
    { context: { templateSourceId: 'src/main.ts:303:21', variantKey: 'v1' } },
  );
  assert.equal(r1.matched, true);
  assert.equal(r1.matchTier, 'exactComponent');
  assert.equal(r1.templateId, 'exact-entry');
  assert.equal(r1.tier, 2);

  const selector2 = createTemplateSelector({ registryEntries: [eVariant, eTemplate] });
  const r2 = selector2.matchElement(
    { hostTagName: 'div', html: targetHtml },
    { context: { templateSourceId: 'src/main.ts:303:21', variantKey: 'v1' } },
  );
  assert.equal(r2.matched, true);
  assert.equal(r2.matchTier, 'exactTemplate', 'exactTemplate 优先于 componentVariant');
  assert.equal(r2.templateId, 'template-entry');
  assert.equal(r2.variantKey, 'v1');

  const r3 = selector2.matchElement(
    { hostTagName: 'div', html: stateHtml },
    { context: { variantKey: 'v2' } },
  );
  assert.equal(r3.matched, true);
  assert.equal(r3.matchTier, 'componentVariant', 'variantKey 不匹配 exactTemplate 时降级到 componentVariant');
  assert.equal(r3.templateId, 'variant-entry');

  const r4 = selector2.matchElement(
    { tagName: 'div', html: '<p class="totally-other">x</p>' },
    { context: { templateSourceId: 'src/not-found.ts:1:1', variantKey: 'nope' } },
  );
  assert.deepEqual(r4, { matched: false, tier: 3, fallbackReason: 'no-template-match' });
});

test('componentVariant 仅允许状态类差异或声明在 allowedVariants 内的变体，严格按 allowedVariants 限制', () => {
  const t = BY_ID.get('src/main.ts:650:21');
  const e = {
    templateId: 'result-stat',
    templateSourceId: t.templateSourceId,
    componentShapeKey: t.componentShapeKey,
    componentShapeSignature: t.componentShapeSignature,
    tagShapeKey: t.tagShapeKey,
    variantKeys: ['default'],
    allowedVariants: ['default', 'highlighted'],
  };
  const sel = createTemplateSelector({ registryEntries: [e] });

  const stateOnly = sel.matchElement({ html: '<div class="result-stat is-selected"><span>伤害</span><b class="rarity-common">42</b></div>' });
  assert.equal(stateOnly.matched, true);
  assert.equal(stateOnly.matchTier, 'componentVariant', '仅 is-selected/rarity-common 状态类差异走 componentVariant');

  const wrongTag = sel.matchElement({ html: '<section class="result-stat is-selected"><span>a</span><b>b</b></section>' });
  assert.equal(wrongTag.matched, false, 'tag 不同不误配');

  const structExtra = sel.matchElement({ html: '<div class="result-stat"><span>a</span><b>b</b><i>c</i></div>' });
  assert.deepEqual(structExtra, { matched: false, tier: 3, fallbackReason: 'no-template-match' }, '未声明的多余子元素不硬配');

  const restricted = createTemplateSelector({
    registryEntries: [{ ...e, allowedVariants: ['only-this'] }],
  });
  const deniedVariant = restricted.matchElement(
    { html: '<div class="result-stat is-selected"><span>a</span><b>b</b></div>' },
    { context: { variantKey: 'other-variant' } },
  );
  assert.equal(deniedVariant.matched, false, 'allowedVariants 显式不含请求变体时不放行');
});

test('不误合并真实结构不同的模板：.detail-stat vs .result-stat、.rarity span vs .key span、cardElement hand vs collection 第 5 槽差异', () => {
  const detailStat = entryFromM0a('src/main.ts:374:39');
  const rarityTpl = entryFromM0a('src/main.ts:443:24');
  const keyTpl = entryFromM0a('src/main.ts:447:19');
  assert.equal(detailStat.tagShapeKey, 'root(div(span(),b()))');
  assert.equal(rarityTpl.tagShapeKey, 'root(span())');
  assert.equal(keyTpl.tagShapeKey, 'root(span())');
  assert.equal(rarityTpl.tagShapeKey, keyTpl.tagShapeKey, 'rarity 与 key 的 tagShapeKey 相同，只能靠 componentShapeKey 区分');

  const selStat = createTemplateSelector({ registryEntries: [detailStat] });
  const resultStatHtml = '<div class="result-stat"><span>出牌数</span><b>12</b></div>';
  const detailStatHtml = '<div class="detail-stat"><span>伤害</span><b>80</b></div>';
  assert.equal(selStat.matchElement({ html: resultStatHtml }).matched, false, '同为 div(span,b) 但 class 为 result-stat 不得误配 detail-stat');
  assert.equal(selStat.matchElement({ html: detailStatHtml }).matchTier, 'exactComponent');

  const selSpans = createTemplateSelector({ registryEntries: [rarityTpl, keyTpl] });
  const rSpan = selSpans.matchElement({ tagName: 'span', className: 'rarity', children: [] });
  assert.equal(rSpan.matched, true);
  assert.equal(rSpan.templateSourceId, 'src/main.ts:443:24');
  assert.notEqual(rSpan.templateSourceId, keyTpl.templateSourceId);

  const kSpan = selSpans.matchElement({ tagName: 'span', className: 'key', children: [] });
  assert.equal(kSpan.templateSourceId, 'src/main.ts:447:19');

  const rarityWithWrongExplicitTag = selSpans.matchElement({
    tagName: 'div',
    className: 'rarity',
    componentShapeKey: rarityTpl.componentShapeKey,
    tagShapeKey: 'root(div())',
  });
  assert.equal(rarityWithWrongExplicitTag.matched, false, 'componentShapeKey 字符串相同但 tag 不一致时不判 exactComponent');

  const handKeys = computeShapeKeys(HAND_INNER_HTML);
  const collKeys = computeShapeKeys(COLLECTION_INNER_HTML);
  assert.equal(handKeys.componentShapeKey, 'cs_6732d29a43407437', '与 M0b 实测手牌 5 子形态 cs_6732d29a43407437 对齐');
  assert.equal(collKeys.componentShapeKey, 'cs_ec999e5b7e0e08af', '与 M0b 实测非手牌 5 子形态 cs_ec999e5b7e0e08af 对齐');
  assert.notEqual(handKeys.tagShapeKey, collKeys.tagShapeKey, 'hand 的 img 在第 2 槽，非 hand 的 img 在第 3 槽');

  const handVariantEntry = entryFromM0a('src/main.ts:441:19', {
    templateId: 'card-hand-variant',
    componentShapeKey: handKeys.componentShapeKey,
    componentShapeSignature: handKeys.componentShapeSignature,
    tagShapeKey: handKeys.tagShapeKey,
    variantKeys: ['hand'],
    allowedVariants: ['hand'],
  });
  const collectionVariantEntry = entryFromM0a('src/main.ts:441:19', {
    templateId: 'card-collection-variant',
    componentShapeKey: collKeys.componentShapeKey,
    componentShapeSignature: collKeys.componentShapeSignature,
    tagShapeKey: collKeys.tagShapeKey,
    variantKeys: ['collection'],
    allowedVariants: ['collection'],
  });

  const collOnlySelector = createTemplateSelector({ registryEntries: [collectionVariantEntry] });
  const misHand = collOnlySelector.matchElement({ html: HAND_INNER_HTML }, { context: { variantKey: 'hand' } });
  assert.deepEqual(misHand, { matched: false, tier: 3, fallbackReason: 'no-template-match' }, '只声明 collection 变体时不得把手牌 .key 第 5 槽误配进去');

  const bothSelector = createTemplateSelector({ registryEntries: [collectionVariantEntry, handVariantEntry] });
  assert.equal(bothSelector.matchElement({ html: HAND_INNER_HTML }).templateId, 'card-hand-variant');
  assert.equal(bothSelector.matchElement({ html: COLLECTION_INNER_HTML }).templateId, 'card-collection-variant');

  const explicitTemplateHit = bothSelector.matchElement(
    { hostTagName: 'button', className: 'card', parentTagName: 'div', textSlots: ['name'] },
    { context: { templateSourceId: 'src/main.ts:441:19', variantKey: 'hand' } },
  );
  assert.equal(explicitTemplateHit.matched, true);
  assert.equal(explicitTemplateHit.matchTier, 'exactTemplate');
  assert.equal(explicitTemplateHit.templateId, 'card-hand-variant');
});

test('L1 准入快速检查：text 目标要求 intrinsicWidthIsolation===true 且槽位数匹配，失败降级 tier 2 而非 L1/L3', () => {
  const base = {
    templateId: 'hud-text',
    templateSourceId: 'src/hud.ts:10:5',
    componentShapeKey: computeShapeKeys('<span class="num"></span>').componentShapeKey,
    tagShapeKey: computeShapeKeys('<span class="num"></span>').tagShapeKey,
    variantKeys: ['default'],
    supportedSlotTypes: ['text'],
    textSlotCount: 2,
  };
  const isolated = { ...base, intrinsicWidthIsolation: true };
  const notIsolated = { ...base, templateId: 'hud-text-not-iso', templateSourceId: 'src/hud-not-iso.ts:10:5', intrinsicWidthIsolation: false };
  const sel = createTemplateSelector({ registryEntries: [isolated, notIsolated] });

  const okL1 = sel.matchElement({ tagName: 'span', html: '<span class="num">1</span>', textSlots: ['a', 'b'] }, { context: { target: 'text' } });
  assert.equal(okL1.matched, true);
  assert.equal(okL1.matchTier, 'exactComponent');
  assert.equal(okL1.tier, 1);
  assert.equal(okL1.downgradeReason, undefined);

  const downgradeNonIso = sel.matchElement(
    { tagName: 'span', html: '<span class="num">1</span>', textSlots: ['a', 'b'], templateSourceId: notIsolated.templateSourceId },
    { context: { target: 'text' } },
  );
  assert.equal(downgradeNonIso.matched, true);
  assert.equal(downgradeNonIso.tier, 2);
  assert.equal(downgradeNonIso.downgradeReason, 'l1-not-admitted');

  const selectorOnlyNonIso = createTemplateSelector({ registryEntries: [notIsolated] });
  const rNonIso = selectorOnlyNonIso.matchElement(
    { tagName: 'span', html: '<span class="num">1</span>', textSlots: ['a', 'b'] },
    { context: { target: 'text' } },
  );
  assert.equal(rNonIso.matched, true);
  assert.equal(rNonIso.tier, 2);
  assert.equal(rNonIso.downgradeReason, 'l1-not-admitted');
  assert.equal(rNonIso.templateId, 'hud-text-not-iso');

  const rCountMismatch = createTemplateSelector({ registryEntries: [isolated] }).matchElement(
    { tagName: 'span', html: '<span class="num">1</span>', textSlots: ['only-one'] },
    { context: { target: 'text' } },
  );
  assert.equal(rCountMismatch.matched, true);
  assert.equal(rCountMismatch.tier, 2);
  assert.equal(rCountMismatch.downgradeReason, 'l1-not-admitted', '候选文本槽位数不匹配降级 L2');

  const rUnsupportedType = createTemplateSelector({ registryEntries: [{ ...isolated, supportedSlotTypes: ['attr'] }] }).matchElement(
    { tagName: 'span', html: '<span class="num">1</span>' },
    { context: { target: 'text' } },
  );
  assert.equal(rUnsupportedType.matched, true);
  assert.equal(rUnsupportedType.tier, 2);
  assert.equal(rUnsupportedType.downgradeReason, 'l1-not-admitted');

  const nonTextTarget = createTemplateSelector({ registryEntries: [notIsolated] }).matchElement(
    { tagName: 'span', html: '<span class="num">1</span>', textSlots: ['a', 'b'] },
    { context: { target: 'attr' } },
  );
  assert.equal(nonTextTarget.matched, true);
  assert.equal(nonTextTarget.tier, 2);
  assert.equal(nonTextTarget.downgradeReason, undefined, '非 text 更新目标不触发 l1-not-admitted');
});

test('与 M0b clash-royale / boxhead 真实归因记录交叉核对：exactComponent 与 unparseable 一致，componentExtension 差异有明确解释', () => {
  for (const m0b of [m0bClash, m0bBoxhead]) {
    const gameId = m0b.game;
    const gameM0a = m0aResults.games.find((g) => g.id === gameId);
    const entries = gameM0a.topTemplates.map((t) => ({
      templateId: t.templateSourceId,
      templateSourceId: t.templateSourceId,
      componentShapeKey: t.componentShapeKey,
      componentShapeSignature: t.componentShapeSignature,
      tagShapeKey: t.tagShapeKey,
      variantKeys: ['default'],
      intrinsicWidthIsolation: false,
      supportedSlotTypes: ['text'],
    }));
    const selector = createTemplateSelector({ registryEntries: entries });
    const records = m0b.attribution.recordAttribution;

    let m0bExact = 0;
    let ourExactOnM0bExact = 0;
    let m0bUnparseable = 0;
    let ourMissOnM0bUnparseable = 0;
    let m0bComponentExt = 0;
    let ourConservativeMissOnExt = 0;

    for (const rec of records) {
      if (rec.tier === 'exactComponent') {
        m0bExact += 1;
        const res = selector.matchElement({
          componentShapeKey: rec.componentShapeKey,
          tagShapeKey: rec.tagShapeKey,
          elementCount: rec.elementCount,
        });
        assert.equal(res.matched, true, `${gameId} seq=${rec.seq} exactComponent 必须命中`);
        assert.equal(res.matchTier, 'exactComponent');
        const m0bIds = new Set(rec.templateSourceIds);
        assert.ok(m0bIds.has(res.templateSourceId), `匹配到的 templateSourceId ${res.templateSourceId} 在 M0b 归因列表内`);
        ourExactOnM0bExact += 1;
      } else if (rec.status === 'unparseable') {
        m0bUnparseable += 1;
        const res = selector.matchElement({ tagName: '', componentShapeKey: rec.componentShapeKey, innerHTMLKind: rec.reason });
        assert.deepEqual(res, { matched: false, tier: 3, fallbackReason: 'no-template-match' });
        ourMissOnM0bUnparseable += 1;
      } else if (rec.tier === 'componentExtension' || rec.tier === 'tagExtension') {
        m0bComponentExt += 1;
        const res = selector.matchElement({
          componentShapeKey: rec.componentShapeKey,
          tagShapeKey: rec.tagShapeKey,
          elementCount: rec.elementCount,
        });
        if (!res.matched) ourConservativeMissOnExt += 1;
      }
    }

    assert.ok(m0bExact > 0);
    assert.equal(ourExactOnM0bExact, m0bExact);
    assert.ok(m0bUnparseable > 0);
    assert.equal(ourMissOnM0bUnparseable, m0bUnparseable);
    assert.equal(
      ourConservativeMissOnExt,
      m0bComponentExt,
      'M0b 的 componentExtension/tagExtension 是宽松子序列超集归因（允许任意子槽插入/片段扩展）；IR 选择器在未声明 allowedVariants/变体 shape 时保守不硬配，因此这些记录返回 L3 回退而非误配到未声明变体',
    );

    const batch = selector.batchMatchSnapshot(m0b);
    assert.equal(batch.totalWrites, records.length);
    assert.equal(batch.unparseableWrites, m0b.attribution.totals.unparseableWrites);
    assert.equal(batch.matchTierCounts.exactComponent, m0b.attribution.coverage.exactComponent.writes);
    assert.equal(batch.matchedWrites, m0b.attribution.coverage.exactComponent.writes);
    assert.equal(batch.componentMatchedWriteShare, m0b.attribution.coverage.exactComponent.writeShare);
    assert.equal(batch.matchTierCounts.unmatched, records.length - batch.matchedWrites);

    const richEntries = entries;
    const collVariantShape = gameId === 'clash-royale' ? computeShapeKeys(COLLECTION_INNER_HTML).componentShapeKey : null;
    if (collVariantShape) {
      const richSel = createTemplateSelector({
        registryEntries: richEntries.map((e) => e.templateSourceId === 'src/main.ts:441:19'
          ? { ...e, variantKeys: ['default', 'collection'], allowedVariants: [{ variantKey: 'collection', componentShapeKey: collVariantShape }] }
          : e),
      });
      const richBatch = richSel.batchMatchSnapshot(m0b);
      assert.ok(richBatch.matchedWrites > batch.matchedWrites, '显式声明 collection 变体 shape 后，对应的 M0b componentExtension 记录命中 componentVariant');
      assert.equal(richBatch.matchTierCounts.componentVariant, richBatch.matchedWrites - batch.matchedWrites);
      assert.equal(
        richBatch.componentMatchedWriteShare,
        Math.round((richBatch.matchedWrites / records.length) * 1e6) / 1e6,
      );
    }
  }
});

test('batchMatchSnapshot 支持 markupSamples（原始 HTML 文本 + target 描述）与扁平节点数组', () => {
  const entries = CR_TEMPLATES.map((t) => ({
    templateId: t.templateSourceId,
    templateSourceId: t.templateSourceId,
    componentShapeKey: t.componentShapeKey,
    componentShapeSignature: t.componentShapeSignature,
    tagShapeKey: t.tagShapeKey,
    variantKeys: ['default'],
  }));
  const selector = createTemplateSelector({ registryEntries: entries });
  const samples = m0bClash.runtimeCapture.markupSamples;
  const batch = selector.batchMatchSnapshot(samples);
  assert.equal(batch.totalWrites, samples.length);
  assert.equal(batch.matchedWrites, 114, '直接对原始 innerHTML 文本算 shape key 也精确命中全部 114 次 exactComponent 写入');
  assert.equal(batch.matchTierCounts.exactComponent, 114);
  assert.equal(batch.unparseableWrites, 35, '35 次空串清空识别为 unparseable');
  assert.equal(batch.componentMatchedWriteShare, m0bClash.attribution.coverage.exactComponent.writeShare);

  const flat = [
    { tagName: 'span', classes: ['rarity'] },
    { tagName: 'div', classes: ['nonexistent-component'], children: [{ tagName: 'p' }] },
  ];
  const flatBatch = selector.batchMatchSnapshot(flat);
  assert.equal(flatBatch.totalWrites, 2);
  assert.equal(flatBatch.matchedWrites, 1);
  assert.equal(flatBatch.unmatchedWrites, 1);
  assert.ok(flatBatch.componentMatchedWriteShare > 0 && flatBatch.componentMatchedWriteShare < 1);
});

test('P2 回归：entry 仅有 tagShapeKey 时根 tagName 前置一致性检查，不被 hostOnly/tagFromHost/allowHostOnly 绕过', () => {
  const divShape = computeShapeKeys('<div class="item"><b>x</b></div>');
  const entry = {
    templateId: 'root-div-only',
    templateSourceId: 'src/main.ts:900:12',
    componentShapeKey: divShape.componentShapeKey,
    tagShapeKey: 'root(div())',
    variantKeys: ['default'],
    intrinsicWidthIsolation: false,
    supportedSlotTypes: ['text'],
  };
  const selector = createTemplateSelector({ registryEntries: [entry] });

  const exactConflict = selector.matchElement({
    tagName: 'span',
    componentShapeKey: divShape.componentShapeKey,
  });
  assert.notEqual(exactConflict.matchTier, 'exactComponent');
  assert.equal(exactConflict.matched, false);

  const templateConflictHostOnly = selector.matchElement(
    { tagName: 'span' },
    { context: { templateSourceId: entry.templateSourceId, variantKey: 'default' } },
  );
  assert.notEqual(templateConflictHostOnly.matchTier, 'exactTemplate');
  assert.equal(templateConflictHostOnly.matched, false);

  const templateConflictWithKey = selector.matchElement(
    { tagName: 'span', componentShapeKey: divShape.componentShapeKey },
    { context: { templateSourceId: entry.templateSourceId, variantKey: 'default' } },
  );
  assert.notEqual(templateConflictWithKey.matchTier, 'exactTemplate');
  assert.equal(templateConflictWithKey.matched, false);

  const exactOk = selector.matchElement({
    tagName: 'div',
    componentShapeKey: divShape.componentShapeKey,
  });
  assert.equal(exactOk.matched, true);
  assert.equal(exactOk.matchTier, 'exactComponent');

  const templateOk = selector.matchElement(
    { tagName: 'div' },
    { context: { templateSourceId: entry.templateSourceId, variantKey: 'default' } },
  );
  assert.equal(templateOk.matched, true);
  assert.equal(templateOk.matchTier, 'exactTemplate');
});
test('M131 对抗回归：同分候选裁决与注册顺序无关（exact / exactTemplate / componentVariant / batch）', () => {
  const shape = computeShapeKeys('<span class="num">1</span>');
  const mk = (id) => ({
    templateId: id, templateSourceId: 'src/' + id + '.ts:1:1',
    componentShapeKey: shape.componentShapeKey, tagShapeKey: shape.tagShapeKey,
    variantKeys: ['default'], intrinsicWidthIsolation: false, supportedSlotTypes: ['text'],
  });
  const el = { tagName: 'span', html: '<span class="num">1</span>' };
  const fwd = createTemplateSelector({ registryEntries: [mk('aaa-entry'), mk('bbb-entry')] });
  const rev = createTemplateSelector({ registryEntries: [mk('bbb-entry'), mk('aaa-entry')] });
  const rf = fwd.matchElement(el);
  const rr = rev.matchElement(el);
  assert.equal(rf.matched, true);
  assert.equal(rf.matchTier, 'exactComponent');
  assert.equal(rr.templateId, rf.templateId, 'exact 平局胜出者不得随注册顺序变化');
  const bf = fwd.batchMatchSnapshot([{ tagName: 'span', classes: ['num'], children: [] }]);
  const br = rev.batchMatchSnapshot([{ tagName: 'span', classes: ['num'], children: [] }]);
  assert.deepEqual(br.records.map((r) => r.templateId), bf.records.map((r) => r.templateId), 'batch 记录不得随注册顺序变化');
  assert.equal(br.matchedWrites, bf.matchedWrites);

  const e1 = { ...mk('t-one'), templateSourceId: 'src/same.ts:1:1', componentShapeKey: 'cs_0000000000000001' };
  const e2 = { ...mk('t-two'), templateSourceId: 'src/same.ts:1:1', componentShapeKey: 'cs_0000000000000002' };
  const ctx = { context: { templateSourceId: 'src/same.ts:1:1', variantKey: 'default' } };
  const tf = createTemplateSelector({ registryEntries: [e1, e2] }).matchElement(el, ctx);
  const tr = createTemplateSelector({ registryEntries: [e2, e1] }).matchElement(el, ctx);
  assert.equal(tf.matchTier, 'exactTemplate');
  assert.equal(tr.templateId, tf.templateId, 'exactTemplate 平局胜出者不得随注册顺序变化');

  const stateShape = computeShapeKeys('<div class="box is-active"><b>1</b></div>');
  const varEl = { html: '<div class="box is-active"><b>1</b></div>' };
  const mkVarEntry = (id) => ({
    templateId: id, templateSourceId: 'src/' + id + '.ts:1:1',
    componentShapeKey: 'cs_00000000000000bb', tagShapeKey: stateShape.tagShapeKey,
    variants: { only: { componentShapeKey: stateShape.componentShapeKey } },
  });
  const vf = createTemplateSelector({ registryEntries: [mkVarEntry('aaa-var'), mkVarEntry('bbb-var')] }).matchElement(varEl);
  const vr = createTemplateSelector({ registryEntries: [mkVarEntry('bbb-var'), mkVarEntry('aaa-var')] }).matchElement(varEl);
  assert.equal(vf.matchTier, 'componentVariant');
  assert.equal(vr.templateId, vf.templateId, 'componentVariant 平局胜出者不得随注册顺序变化');

  const isoShape = computeShapeKeys('<span class="num"></span>');
  const isoBase = {
    componentShapeKey: isoShape.componentShapeKey, tagShapeKey: isoShape.tagShapeKey,
    variantKeys: ['default'], supportedSlotTypes: ['text'], textSlotCount: 2,
  };
  const iso = { ...isoBase, templateId: 'hud-text', templateSourceId: 'src/hud.ts:10:5', intrinsicWidthIsolation: true };
  const notIso = { ...isoBase, templateId: 'hud-text-not-iso', templateSourceId: 'src/hud-not-iso.ts:10:5', intrinsicWidthIsolation: false };
  const isoEl = { tagName: 'span', html: '<span class="num">1</span>', textSlots: ['a', 'b'] };
  const lf = createTemplateSelector({ registryEntries: [iso, notIso] }).matchElement(isoEl, { context: { target: 'text' } });
  const lr = createTemplateSelector({ registryEntries: [notIso, iso] }).matchElement(isoEl, { context: { target: 'text' } });
  assert.equal(lr.templateId, lf.templateId, 'L1 隔离候选胜出者不得随注册顺序变化');
  assert.equal(lr.tier, lf.tier);
});

test('M131 对抗回归：variants 对象键序不得改变返回 variantKey（同分取排序首项）', () => {
  const stateShape = computeShapeKeys('<div class="box is-active"><b>1</b></div>');
  const mkEntry = (firstKey) => {
    const variants = firstKey === 'zKey'
      ? { zKey: { componentShapeKey: stateShape.componentShapeKey }, aKey: { componentShapeKey: stateShape.componentShapeKey } }
      : { aKey: { componentShapeKey: stateShape.componentShapeKey }, zKey: { componentShapeKey: stateShape.componentShapeKey } };
    return {
      templateId: 'var-tie', templateSourceId: 'src/v.ts:1:1',
      componentShapeKey: 'cs_00000000000000bb', tagShapeKey: stateShape.tagShapeKey, variants,
    };
  };
  const el = { html: '<div class="box is-active"><b>1</b></div>' };
  const r1 = createTemplateSelector({ registryEntries: [mkEntry('zKey')] }).matchElement(el);
  const r2 = createTemplateSelector({ registryEntries: [mkEntry('aKey')] }).matchElement(el);
  assert.equal(r1.matched, true);
  assert.equal(r1.matchTier, 'componentVariant');
  assert.equal(r2.variantKey, r1.variantKey, '对象键序变化不得改变胜出 variantKey');
  assert.equal(r1.variantKey, 'aKey', '同分变体按 variantKey 码元序确定性裁决');
});

test('M131 对抗回归：数值 templateSourceId 与字符串请求同值（exact 来源偏好）', () => {
  const shape = computeShapeKeys('<span class="num">1</span>');
  const numeric = {
    templateId: 'num-source', templateSourceId: 44119,
    componentShapeKey: shape.componentShapeKey, tagShapeKey: shape.tagShapeKey, variantKeys: ['default'],
  };
  const textual = {
    templateId: 'str-source', templateSourceId: 'src/other.ts:1:1',
    componentShapeKey: shape.componentShapeKey, tagShapeKey: shape.tagShapeKey, variantKeys: ['default'],
  };
  const sel = createTemplateSelector({ registryEntries: [textual, numeric] });
  const res = sel.matchElement(
    { tagName: 'span', html: '<span class="num">1</span>' },
    { context: { templateSourceId: '44119' } },
  );
  assert.equal(res.matched, true);
  assert.equal(res.templateId, 'num-source', '数值来源 ID 应与等值字符串请求同值偏好');
});

test('M131 对抗回归：注册后外部突变与暴露 entries 推送不得改变裁决', () => {
  const shape = computeShapeKeys('<span class="num">1</span>');
  const entry = {
    templateId: 'before-mutation', templateSourceId: 'src/m.ts:1:1',
    componentShapeKey: shape.componentShapeKey, tagShapeKey: shape.tagShapeKey, variantKeys: ['default'],
  };
  const sel = createTemplateSelector({ registryEntries: [entry] });
  const el = { tagName: 'span', html: '<span class="num">1</span>' };
  const before = sel.matchElement(el);
  assert.equal(before.templateId, 'before-mutation');
  entry.templateId = 'after-mutation';
  entry.componentShapeKey = 'cs_ffffffffffffffff';
  entry.variantKeys = ['changed'];
  const after = sel.matchElement(el);
  assert.equal(after.matched, true);
  assert.equal(after.templateId, 'before-mutation', '注册后突变原 entry 不得改变已建索引裁决');
  assert.equal(after.componentShapeKey, shape.componentShapeKey);
  assert.equal(Object.isFrozen(sel.entries), true, '暴露的 entries 应为冻结副本');
  assert.throws(() => { sel.entries.push({ templateId: 'sneaked' }); }, TypeError);
  assert.equal(sel.matchElement(el).templateId, 'before-mutation');
  assert.equal(sel.size, 1);
});

test('M131 对抗回归：空/非法输入统一未命中且不抛错', () => {
  const shape = computeShapeKeys('<span class="num">1</span>');
  const sel = createTemplateSelector({ registryEntries: [{
    templateId: 'only', templateSourceId: 'src/o.ts:1:1',
    componentShapeKey: shape.componentShapeKey, tagShapeKey: shape.tagShapeKey, variantKeys: ['default'],
  }] });
  for (const input of [null, undefined, {}, { html: '' }, { html: '   ' }, { html: '<!--x-->' }, 'str', 42, []]) {
    const res = sel.matchElement(input);
    assert.equal(res.matched, false, '空/非法输入应统一未命中: ' + JSON.stringify(input));
    assert.equal(res.tier, 3);
  }
  const emptySel = createTemplateSelector();
  assert.equal(emptySel.matchElement({ tagName: 'span', html: '<span class="num">1</span>' }).matched, false);
  assert.equal(emptySel.size, 0);
});

test('M131 对抗回归：签名派生 base key 对类序不敏感且与 HTML 直算一致', () => {
  const sigA = shapeKeysFromSignature('root(div.box.is-active())', { normalized: true }).componentShapeKey;
  const sigB = shapeKeysFromSignature('root(div.is-active.box())', { normalized: true }).componentShapeKey;
  assert.equal(sigA, sigB, '签名类序变化不得改变 normalized base key');
});
