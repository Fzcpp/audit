import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  attributeRuntime,
  analyzeRuntimeMarkup,
  buildM0aIndex,
  matchRuntimeMarkupToIndex,
  matchShapeTrees,
  parseShapeSignature,
  safeRatio,
  serializeM0aIndex,
  serializeShapeTree,
  serializeTagTree,
  MATCH_TIERS,
  UNPARSEABLE_REASONS,
} from '../../tools/m0b/lib/shape-attribution.mjs';

const auditRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const m0aResults = JSON.parse(fs.readFileSync(path.join(auditRoot, 'reports', 'm0a', 'm0a-results.json'), 'utf8'));

const DETAIL_HTML = '<div class="detail-hero" style="--detail-rarity:#8cb4d4"><div class="detail-art"><img src="x" alt="" draggable="false"></div><div class="detail-meta"><span class="detail-rarity">普通 · 部队</span><div class="detail-name"><h3>骑士</h3><i>◈ 3</i></div><span class="detail-kind">已加入当前卡组</span></div></div><p class="detail-desc">desc</p><div class="detail-stats"><div class="detail-stat"><span>生命</span><b>1</b></div><div class="detail-stat"><span>伤害</span><b>2</b></div></div>';
const CARD_COLLECTION_HTML = '<span class="cost">3</span><span class="rarity">普通</span><span class="art"><img src="x" alt="" draggable="false"></span><span class="lvl">1</span><span class="name">骑士</span>';
const CARD_HAND_HTML = '<span class="cost">3</span><span class="art"><img src="x" alt="" draggable="false"></span><span class="lvl">1</span><span class="name">骑士</span><span class="key">1</span>';
const MINI_CARD_HTML = '<img src="x" alt="" draggable="false"><i>3</i>';
const PRESET_HTML = '<b>均衡推进</b><small>新手推荐 · 攻守兼备</small>';
const DETAIL_STAT_HTML = '<div class="detail-stat"><span>生命</span><b>100</b></div>';
const CROWN_HTML = '<span class="crown filled"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18.6h"></path><path d="M5.2 20.2h"></path></svg></span><span class="crown"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 18.6h"></path><path d="M5.2 20.2h"></path></svg></span>';

test('parseShapeSignature / serializeShapeTree / serializeTagTree 往返与错误签名', () => {
  const sig = 'root(div.detail-hero(div.detail-art(img()),div.detail-meta(span.detail-rarity(),div.detail-name(h3(),i()),span.detail-kind())),p.detail-desc(),div.detail-stats())';
  const tree = parseShapeSignature(sig);
  assert.equal(tree.tag, 'root');
  assert.equal(tree.children.length, 3);
  assert.equal(tree.children[0].classes[0], 'detail-hero');
  assert.equal(serializeShapeTree(tree), sig);
  assert.equal(serializeTagTree(tree), 'root(div(div(img()),div(span(),div(h3(),i()),span())),p(),div())');
  assert.throws(() => parseShapeSignature('div()'), /must start with root/);
  assert.throws(() => parseShapeSignature('root(div.'), /expected token|expected/);
  assert.throws(() => parseShapeSignature('root(div() extra'), /expected|trailing/);
});

test('M0a 索引对 clash-royale / boxhead 完整列出并保留静态权重', () => {
  const cr = buildM0aIndex(m0aResults, 'clash-royale');
  assert.equal(cr.indexComplete, true);
  assert.equal(cr.templates.length, 11);
  assert.equal(cr.componentGroups.length, 10);
  assert.equal(cr.tagGroups.length, 7);
  assert.equal(cr.byTemplateSourceId.get('src/main.ts:441:19').componentShapeKey, 'cs_2b5502d232e930c7');
  const cardGroup = cr.byComponentShapeKey.get('cs_2b5502d232e930c7');
  assert.equal(cardGroup.templateSourceIds.join(','), 'src/main.ts:441:19');
  assert.equal(cardGroup.nodeCount, 5);
  assert.ok(cardGroup.staticWeights.estimatedNodes > 0);

  const bh = buildM0aIndex(m0aResults, 'boxhead');
  assert.equal(bh.indexComplete, true);
  assert.equal(bh.templates.length, 24);
  assert.equal(bh.componentGroups.length, 16);
  assert.ok(bh.byComponentShapeKey.has('cs_ca4d02f766d6d483'));

  assert.throws(() => buildM0aIndex(m0aResults, 'no-such-game'), /no game entry/);

  const serialized = serializeM0aIndex(cr);
  assert.equal(serialized.templates.length, 11);
  assert.equal(serialized.componentGroups.length, 10);
  assert.equal(JSON.stringify(serialized).includes('"tree"'), false, 'serialized M0a index must not leak internal tree objects');
  assert.doesNotThrow(() => JSON.stringify(serialized));
});

test('运行时 innerHTML 串按 componentShapeKey / tagShapeKey 归因到 M0a 模板组', () => {
  const cr = buildM0aIndex(m0aResults, 'clash-royale');

  const detail = matchRuntimeMarkupToIndex({ text: DETAIL_HTML }, cr);
  assert.equal(detail.status, 'parsed');
  assert.equal(detail.match.tier, 'componentExtension');
  assert.deepEqual(detail.match.templateSourceIds, ['src/main.ts:363:10']);
  assert.ok(detail.match.expansions >= 1, '嵌套 detail-stat 片段展开被记为 expansion');
  assert.equal(detail.runtime.elementCount, 11 + 2 * 3, '11 个骨架元素 + 2 个 detail-stat 行(各 3 元素)');

  const card = matchRuntimeMarkupToIndex({ text: CARD_COLLECTION_HTML }, cr);
  assert.equal(card.match.tier, 'componentExtension');
  assert.deepEqual(card.match.templateSourceIds, ['src/main.ts:441:19']);
  assert.equal(card.match.insertions, 1, '条件 rarity 片段作为插入兄弟归因');

  const hand = matchRuntimeMarkupToIndex({ text: CARD_HAND_HTML }, cr);
  assert.equal(hand.match.tier, 'componentExtension');
  assert.deepEqual(hand.match.templateSourceIds, ['src/main.ts:441:19']);
  assert.equal(hand.match.insertions, 1, '条件 key 片段作为插入兄弟归因');

  const mini = matchRuntimeMarkupToIndex({ text: MINI_CARD_HTML }, cr);
  assert.equal(mini.match.tier, 'exactComponent');
  assert.deepEqual(mini.match.templateSourceIds, ['src/main.ts:212:22']);

  const preset = matchRuntimeMarkupToIndex({ text: PRESET_HTML }, cr);
  assert.equal(preset.match.tier, 'exactComponent');
  assert.deepEqual(preset.match.templateSourceIds, ['src/main.ts:303:21']);

  const stat = matchRuntimeMarkupToIndex({ text: DETAIL_STAT_HTML }, cr);
  assert.equal(stat.match.tier, 'exactComponent');
  assert.deepEqual(stat.match.templateSourceIds, ['src/main.ts:374:39']);

  const crown = matchRuntimeMarkupToIndex({ text: CROWN_HTML }, cr);
  assert.equal(crown.status, 'parsed');
  assert.equal(crown.match.tier, 'tagExtension', '动态 class + 内联 svg 仅命中 tag 层级模板');
  assert.ok(crown.match.insertions > 0);
  assert.deepEqual(crown.runtime && analyzeRuntimeMarkup(CROWN_HTML).tagShapeKey, crown.runtime.tagShapeKey);

  const unknown = matchRuntimeMarkupToIndex({ text: '<div class="unknown-box"><span>a</span></div>' }, cr);
  assert.equal(unknown.status, 'parsed');
  assert.equal(unknown.match.tier, 'unmatched');
  assert.deepEqual(unknown.match.templateSourceIds, []);

  const boxhead = buildM0aIndex(m0aResults, 'boxhead');
  const mapCard = matchRuntimeMarkupToIndex({
    text: '<span class="no">01</span><span class="nm">方块房</span>',
  }, boxhead);
  assert.equal(mapCard.match.tier, 'exactComponent');
  assert.deepEqual(mapCard.match.templateSourceIds, ['ui/menu.js:94:9']);
  const slot = matchRuntimeMarkupToIndex({
    text: '<span class="k">1</span><span class="n">手枪</span><span class="a">∞</span>',
  }, boxhead);
  assert.equal(slot.match.tier, 'exactComponent');
  assert.deepEqual(slot.match.templateSourceIds, ['ui/hud.js:98:40']);
});

test('matchShapeTrees 支持片段展开与插入但拒绝根级/标签/静态类不匹配', () => {
  const template = parseShapeSignature('root(span.cost(),span.art(img()),span.lvl())');
  const runtime = parseShapeSignature('root(span.cost(),span.rarity(),span.art(img()),span.lvl(),span.extra())');
  const res = matchShapeTrees(runtime, template, { allowExpansion: true });
  assert.equal(res.matched, true);
  assert.equal(res.insertions, 2);
  const strict = matchShapeTrees(runtime, template, { allowExpansion: false });
  assert.equal(strict.matched, false);
  const leafTemplate = parseShapeSignature('root(div.a())');
  const leafRuntime = parseShapeSignature('root(div.a(span.x(),b.y()))');
  assert.equal(matchShapeTrees(leafRuntime, leafTemplate).matched, true);
  const wrongClass = parseShapeSignature('root(div.b())');
  assert.equal(matchShapeTrees(leafRuntime, wrongClass).matched, false);
  const emptyRootTemplate = parseShapeSignature('root()');
  assert.equal(matchShapeTrees(parseShapeSignature('root(div())'), emptyRootTemplate).matched, false, '根节点不允许片段展开');
  assert.equal(matchShapeTrees(parseShapeSignature('root(span.a())'), parseShapeSignature('root(span.a())'), { ignoreClasses: true }).matched, true);
});

test('畸形/空/截断/非字符串输入容错且不抛异常', () => {
  const cr = buildM0aIndex(m0aResults, 'clash-royale');
  assert.equal(matchRuntimeMarkupToIndex(null, cr).reason, 'invalidRecord');
  assert.equal(matchRuntimeMarkupToIndex('not-object', cr).reason, 'invalidRecord');
  assert.equal(matchRuntimeMarkupToIndex({}, cr).reason, 'invalidTextType');
  assert.equal(matchRuntimeMarkupToIndex({ text: 123 }, cr).reason, 'invalidTextType');
  assert.equal(matchRuntimeMarkupToIndex({ text: '' }, cr).reason, 'emptyClear');
  assert.equal(matchRuntimeMarkupToIndex({ text: '   \n\t' }, cr).reason, 'emptyClear');
  assert.equal(matchRuntimeMarkupToIndex({ text: 'plain text only' }, cr).reason, 'textOnly');
  assert.equal(matchRuntimeMarkupToIndex({ text: '1 < 2 && 3 > 2' }, cr).reason, 'textOnly');
  assert.equal(matchRuntimeMarkupToIndex({ text: '<div>x</div>', truncated: true }, cr).reason, 'truncated');
  assert.equal(matchRuntimeMarkupToIndex({ text: '<div>x</div>', textOmitted: true }, cr).reason, 'textOmitted');
  const malformed = matchRuntimeMarkupToIndex({ text: '<div><span class="a">x</div></not-open><p a="1"><img src="x"' }, cr);
  assert.equal(malformed.status, 'parsed');
  assert.ok(malformed.runtime.elementCount >= 3, '容错解析仍产出可归因骨架');
  assert.equal(Number.isFinite(malformed.runtime.elementCount), true);

  const weird = matchRuntimeMarkupToIndex({ text: '<div class="a"><span class="b">x</span></div><style>.a+.b{}</style>' }, cr);
  assert.ok(['parsed', 'unparseable'].includes(weird.status));
  assert.equal(Number.isFinite(safeRatio(1, 0)), true);
  assert.equal(safeRatio(1, 0), 0);
  assert.equal(safeRatio(NaN, 3), 0);
});

function makeSnapshot(records, countersOverride = {}, extra = {}) {
  return {
    counters: {
      innerHTML: { calls: records.filter((r) => r && r.kind === 'innerHTML').length, changed: 0, unchanged: 0, empty: 0, truncated: 0, bytes: 0, textOmitted: 0, ...(countersOverride.innerHTML || {}) },
      insertAdjacentHTML: { calls: 0, changed: 0, unchanged: 0, empty: 0, truncated: 0, bytes: 0, textOmitted: 0, ...(countersOverride.insertAdjacentHTML || {}) },
    },
    ring: {
      capacity: 20000,
      pushed: records.length,
      size: records.length,
      overwritten: 0,
      textCharsUsed: 0,
      textOmitted: 0,
      records,
      ...(extra.ring || {}),
    },
  };
}

test('attributeRuntime 统计写入数、节点权重、覆盖率与不可解析分项', () => {
  const cr = buildM0aIndex(m0aResults, 'clash-royale');
  const records = [
    { seq: 1, t: 10, kind: 'innerHTML', target: { key: 'div#title-deck-preview' }, text: '' },
    { seq: 2, t: 11, kind: 'innerHTML', target: { key: 'span.mini-card' }, text: MINI_CARD_HTML, changed: true },
    { seq: 3, t: 12, kind: 'innerHTML', target: { key: 'button.card' }, text: CARD_COLLECTION_HTML, changed: true },
    { seq: 4, t: 13, kind: 'innerHTML', target: { key: 'div#card-detail' }, text: DETAIL_HTML, changed: true },
    { seq: 5, t: 14, kind: 'innerHTML', target: { key: 'div#error' }, text: '<div class="unknown"><span>x</span></div>', changed: true },
    { seq: 6, t: 15, kind: 'innerHTML', target: { key: 'span.crown' }, text: CROWN_HTML, changed: true },
    { seq: 7, t: 16, kind: 'innerHTML', target: { key: 'button.sel' }, text: '开', changed: false },
    { seq: 8, t: 17, kind: 'innerHTML', target: { key: 'div#cut' }, text: '<div>x</div>', truncated: true },
  ];
  const snap = makeSnapshot(records);
  const attr = attributeRuntime(snap, cr);
  assert.equal(attr.ringCoverage.capturedAllMarkupCalls, true);
  assert.equal(attr.totals.capturedMarkupWrites, 8);
  assert.equal(attr.totals.parseableWrites, 5);
  assert.equal(attr.totals.unparseableWrites, 3);
  assert.equal(attr.unparseableByReason.emptyClear, 1);
  assert.equal(attr.unparseableByReason.textOnly, 1);
  assert.equal(attr.unparseableByReason.truncated, 1);
  const expectedUnparseable = Object.values(attr.unparseableByReason).reduce((a, b) => a + b, 0);
  assert.equal(expectedUnparseable, attr.totals.unparseableWrites);

  const exactWrites = attr.tierCounts.exactComponent.writes;
  const extWrites = attr.tierCounts.componentExtension.writes;
  const tagExtWrites = attr.tierCounts.tagExtension.writes;
  const unmatchedWrites = attr.tierCounts.unmatched.writes;
  assert.equal(exactWrites + extWrites + tagExtWrites + unmatchedWrites, attr.totals.parseableWrites);
  assert.equal(exactWrites, 1);
  assert.equal(extWrites, 2);
  assert.equal(tagExtWrites, 1);
  assert.equal(unmatchedWrites, 1);
  const nodesSum = MATCH_TIERS.reduce((acc, t) => acc + attr.tierCounts[t].nodes, 0);
  assert.equal(nodesSum, attr.totals.parsedElementNodes);
  assert.equal(attr.coverage.exactComponent.nodes, attr.tierCounts.exactComponent.nodes);
  assert.equal(attr.coverage.componentMatched.nodes, attr.tierCounts.exactComponent.nodes + attr.tierCounts.componentExtension.nodes);
  assert.equal(attr.coverage.anyTemplateMatched.nodes, attr.totals.parsedElementNodes - attr.tierCounts.unmatched.nodes);
  assert.ok(attr.coverage.componentMatched.nodeShare > 0.6);
  assert.equal(attr.runtimeShapes.length >= 5, true);
  assert.equal(attr.recordAttribution.length, 8);
  assert.equal(attr.templateGroups.find((g) => g.componentShapeKey === 'cs_2b5502d232e930c7').runtimeInstances, 1);
  assert.equal(attr.templateGroups.find((g) => g.componentShapeKey === 'cs_7afcf5eaefc57007').runtimeInstances, 0, '动态 class 的 crown 不归入 svg 模板组');
  for (const r of attr.recordAttribution) {
    assert.equal(Number.isFinite(r.elementCount), true);
  }
  assert.doesNotThrow(() => JSON.stringify(attr));
  assert.equal(JSON.stringify(attr).includes('NaN'), false);

  const again = attributeRuntime(snap, cr);
  assert.deepEqual(again, attr, '归因结果可复算且确定');
});

test('attributeRuntime 对缺环记录/空快照/NaN 字段保守收敛', () => {
  const cr = buildM0aIndex(m0aResults, 'clash-royale');
  const missing = attributeRuntime(
    makeSnapshot([{ seq: 1, kind: 'innerHTML', target: { key: 'div#x' }, text: MINI_CARD_HTML }], { innerHTML: { calls: 5 } }),
    cr,
  );
  assert.equal(missing.ringCoverage.capturedAllMarkupCalls, false);
  assert.equal(missing.totals.capturedMarkupWrites, 1);
  assert.equal(missing.totals.parseableWrites, 1);

  for (const bad of [null, undefined, {}, { ring: {} }, { ring: { records: 'nope' } }, { counters: { innerHTML: { calls: NaN } }, ring: { records: [null, 42, {}] } }]) {
    const out = attributeRuntime(bad, cr);
    assert.equal(Number.isFinite(out.totals.capturedMarkupWrites), true);
    assert.equal(Number.isFinite(out.coverage.componentMatched.nodeShare), true);
    assert.equal(out.coverage.componentMatched.nodeShare >= 0 && out.coverage.componentMatched.nodeShare <= 1, true);
    for (const reason of UNPARSEABLE_REASONS) assert.equal(Number.isFinite(out.unparseableByReason[reason]), true);
  }
});
