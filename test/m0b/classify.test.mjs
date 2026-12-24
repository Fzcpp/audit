import test from 'node:test';
import assert from 'node:assert/strict';

import { analyzeSkeleton } from '../../tools/m0/skeleton.mjs';
import { matchRuntimeMarkupToIndex, buildM0aIndex } from '../../tools/m0b/lib/shape-attribution.mjs';
import { attributeRuntime } from '../../tools/m0b/lib/shape-attribution.mjs';
import {
  TIER_RULES,
  TIER_RULES_VERSION,
  classifyRuntime,
  recomputeTierSummary,
  tierRatio,
  validateTierConservation,
} from '../../tools/m0b/lib/classify.mjs';
import { buildRuntimeGameReport } from '../../tools/m0b/lib/report.mjs';

const skeleton = analyzeSkeleton('<span class="cost">__M0_EXPR_0__</span>');
const fixtureResults = {
  games: [
    {
      id: 'fixture-game',
      topListLimit: 30,
      topTemplatesTotalAvailable: 1,
      topTemplates: [
        {
          templateSourceId: 'fixture.ts:1:1',
          skeletonElementCount: skeleton.elementCount,
          estimatedInstances: 1,
          estimatedNodes: 1,
          occurrenceNodes: 1,
          lowerBoundNodes: 1,
          tagShapeKey: skeleton.tagShapeKey,
          componentShapeKey: skeleton.componentShapeKey,
          componentShapeSignature: skeleton.componentShapeSignature,
        },
      ],
    },
  ],
};
const fixtureIndex = buildM0aIndex(fixtureResults, 'fixture-game');

function fixtureSnapshot() {
  const records = [
    { seq: 1, t: 1, kind: 'innerHTML', target: { key: 'div#a' }, text: '<span class="cost">3</span>', changed: true },
    { seq: 2, t: 2, kind: 'innerHTML', target: { key: 'div#b' }, text: '<div class="unknown">x</div>', changed: true },
    { seq: 3, t: 3, kind: 'innerHTML', target: { key: 'div#c' }, text: '', changed: true },
    { seq: 4, t: 4, kind: 'innerHTML', target: { key: 'div#d' }, text: '<span class="cost">3</span>', truncated: true, changed: false },
    { seq: 5, t: 5, kind: 'innerHTML', target: { key: 'div#e' }, text: '<span class="cost">4</span>', changed: true },
  ];
  return {
    counters: {
      innerHTML: { calls: 5, changed: 4, unchanged: 1, empty: 1, truncated: 1, bytes: 100, textOmitted: 0 },
      insertAdjacentHTML: { calls: 0, changed: 0, unchanged: 0, empty: 0, truncated: 0, bytes: 0, textOmitted: 0 },
      createElement: { calls: 2, byTag: { button: { calls: 2, changed: 0 } } },
      createElementNS: { calls: 0, byTag: {} },
      appendChild: { calls: 3, changed: 2, byTarget: { 'div#a': { calls: 3, changed: 2 } } },
      insertBefore: { calls: 0, changed: 0, byTarget: {} },
      removeChild: { calls: 1, changed: 1, byTarget: { 'div#a': { calls: 1, changed: 1 } } },
      replaceChildren: { calls: 1, changed: 1, byTarget: { 'div#a': { calls: 1, changed: 1 } } },
    },
    textContent: {
      calls: 12,
      changed: 7,
      unchanged: 5,
      byTarget: {
        'b#timer': { calls: 10, changed: 5, leaf: true },
        'div#container': { calls: 1, changed: 1, leaf: false },
        span: { calls: 1, changed: 1, leaf: true },
      },
    },
    classList: {
      add: { calls: 1, changed: 1, byTarget: { 'button#y': { calls: 1, changed: 1 } }, byToken: { in: { calls: 1, changed: 1 } } },
      remove: { calls: 0, changed: 0, byTarget: {}, byToken: {} },
      toggle: {
        calls: 3,
        changed: 2,
        byTarget: { body: { calls: 2, changed: 1 }, 'button#x': { calls: 1, changed: 1 } },
        byToken: {},
      },
      replace: { calls: 0, changed: 0, byTarget: {}, byToken: {} },
    },
    styleSetProperty: {
      calls: 21,
      changed: 16,
      unchanged: 5,
      byProp: { '--p': { calls: 20, changed: 15 }, width: { calls: 1, changed: 1 } },
      byTarget: { 'i@#elixir-bar': { calls: 20, changed: 15 }, 'div#x': { calls: 1, changed: 1 } },
      customByTarget: { '--p@i@#elixir-bar': { calls: 20, changed: 15 } },
    },
    setAttribute: {
      calls: 3,
      changed: 3,
      unchanged: 0,
      byAttr: { 'aria-pressed': { calls: 2, changed: 2 }, title: { calls: 1, changed: 1 } },
      byTarget: {},
      attrByTarget: {},
    },
    removeAttribute: {
      calls: 1,
      changed: 1,
      unchanged: 0,
      byAttr: { hidden: { calls: 1, changed: 1 } },
      byTarget: {},
    },
    mutations: {
      records: 5,
      addedNodes: 4,
      removedNodes: 2,
      addedElements: 3,
      removedElements: 1,
      addedTexts: 1,
      removedTexts: 1,
      attrMutations: 6,
      charDataMutations: 2,
      attributeNames: { hidden: 2, style: 3, 'data-x': 1 },
      attrNameOverflow: 0,
      bucketPushed: 2,
      bucketOverwritten: 0,
      rafBuckets: [],
    },
    ring: {
      capacity: 20000,
      pushed: 5,
      size: 5,
      overwritten: 0,
      textCharsUsed: 100,
      textOmitted: 0,
      records,
    },
  };
}

test('fixture 归因：exactComponent / unmatched / emptyClear / truncated 可区分', () => {
  const snapshot = fixtureSnapshot();
  const attr = attributeRuntime(snapshot, fixtureIndex);
  const tiers = attr.recordAttribution.map((r) => r.tier);
  assert.deepEqual(tiers, ['exactComponent', 'unmatched', 'unparseable', 'unparseable', 'exactComponent']);
  assert.equal(attr.recordAttribution[2].reason, 'emptyClear');
  assert.equal(attr.recordAttribution[3].reason, 'truncated');
  assert.equal(attr.recordAttribution[0].templateSourceIds[0], 'fixture.ts:1:1');
  assert.equal(matchRuntimeMarkupToIndex({ text: '<span class="cost">4</span>' }, fixtureIndex).match.tier, 'exactComponent');
});

test('classifyRuntime 对全部包裹调用给出守恒的 L1/L2/L3 估算与理由', () => {
  const snapshot = fixtureSnapshot();
  const attr = attributeRuntime(snapshot, fixtureIndex);
  const tier = classifyRuntime({ gameId: 'fixture-game', snapshot, attribution: attr });

  assert.equal(tier.label, '【估算】');
  assert.equal(tier.rulesVersion, TIER_RULES_VERSION);
  assert.equal(tier.totals.wrappedCalls, 53);
  assert.equal(tier.totals.wrappedChanged, 40);
  assert.equal(tier.totals.l1Calls, 31);
  assert.equal(tier.totals.l2Calls, 20);
  assert.equal(tier.totals.l3Calls, 2);
  assert.equal(tier.totals.l1Changed, 21);
  assert.equal(tier.totals.l2Changed, 18);
  assert.equal(tier.totals.l3Changed, 1);
  assert.equal(tier.conservation.callsConserved, true);
  assert.equal(tier.conservation.changedConserved, true);
  assert.deepEqual(validateTierConservation(tier), []);

  assert.equal(tier.tiers.L1.byReason.customPropertySlotPatch.calls, 20);
  assert.equal(tier.tiers.L1.byReason.customPropertySlotPatch.changed, 15);
  assert.equal(tier.tiers.L1.byReason.directTextSlotLeaf.calls, 10);
  assert.equal(tier.tiers.L1.byReason.directTextSlotLeaf.changed, 5);
  assert.equal(tier.tiers.L1.byReason.visibilityAttributeToggle.calls, 1);

  assert.equal(tier.tiers.L2.byReason.templateComponentRebuild.calls, 2);
  assert.equal(tier.tiers.L2.byReason.markupClearContainer.calls, 1);
  assert.equal(tier.tiers.L2.byReason.domElementAllocation.calls, 2);
  assert.equal(tier.tiers.L2.byReason.structureMutation.calls, 5);
  assert.equal(tier.tiers.L2.byReason.structureMutation.changed, 4);
  assert.equal(tier.tiers.L2.byReason.rootStateClassToggle.calls, 2);
  assert.equal(tier.tiers.L2.byReason.classStatePatch.calls, 2);
  assert.equal(tier.tiers.L2.byReason.textContentContainerReplace.calls, 1);
  assert.equal(tier.tiers.L2.byReason.textTargetBareLeaf.calls, 1);
  assert.equal(tier.tiers.L2.byReason.standardStylePropertyRecalc.calls, 1);
  assert.equal(tier.tiers.L2.byReason.attributeStatePatch.calls, 2);
  assert.equal(tier.tiers.L2.byReason.attributeRecalc.calls, 1);

  assert.equal(tier.tiers.L3.byReason.templateNotCovered.calls, 1);
  assert.equal(tier.tiers.L3.byReason.markupUnavailable.calls, 1);
  assert.equal(tier.tiers.L3.byReason.markupUnavailable.changed, 0);

  assert.equal(tier.observerAddendum.hiddenAttributeMutations, 2);
  assert.equal(tier.observerAddendum.styleAttributeMutations, 3);
  assert.equal(tier.observerAddendum.dataAttributeMutations, 1);
  assert.equal(tier.observerAddendum.allAttributeMutations, 6);

  assert.equal(tier.tiers.L1.shareOfCalls, tierRatio(31, 53));
  assert.equal(tier.tiers.L2.shareOfCalls, tierRatio(20, 53));
  assert.equal(tier.tiers.L3.shareOfCalls, tierRatio(2, 53));
  for (const t of ['L1', 'L2', 'L3']) {
    for (const [reason, entry] of Object.entries(tier.tiers[t].byReason)) {
      assert.ok(TIER_RULES.some((r) => r.id === entry.ruleId), `${t}.${reason} references unknown ruleId ${entry.ruleId}`);
    }
  }
  assert.doesNotThrow(() => JSON.stringify(tier));
  const again = classifyRuntime({ gameId: 'fixture-game', snapshot, attribution: attr });
  assert.deepEqual(again, tier, '相同输入重复分类应完全一致');
});

test('缺失聚合桶/NaN/字符串数值仍守恒且有限', () => {
  const snapshot = {
    counters: {
      innerHTML: { calls: 2, changed: 2 },
      insertAdjacentHTML: { calls: 'abc', changed: NaN },
      createElement: { calls: 1 },
      appendChild: { calls: 2, changed: 1 },
    },
    textContent: { calls: 5, changed: 2, byTarget: {} },
    classList: { toggle: { calls: 2, changed: 1, byTarget: {} } },
    styleSetProperty: { calls: 2, changed: 1, byProp: {} },
    setAttribute: { calls: 1, changed: 1, byAttr: {} },
    removeAttribute: { calls: 0, changed: 0, byAttr: {} },
    mutations: {},
  };
  const tier = classifyRuntime({ gameId: 'x', snapshot, attribution: { recordAttribution: [] } });
  assert.equal(tier.conservation.callsConserved, true);
  assert.equal(tier.conservation.changedConserved, true);
  assert.equal(tier.tiers.L3.byReason.markupWriteNotRetainedInRing.calls, 2);
  assert.equal(tier.tiers.L3.byReason.markupWriteNotRetainedInRing.changed, 2);
  assert.equal(tier.tiers.L2.byReason.textTargetUnclassified.calls, 5);
  assert.equal(tier.tiers.L2.byReason.classListUntracked.calls, 2);
  assert.equal(tier.tiers.L2.byReason.standardStylePropertyRecalc.calls, 2);
  assert.equal(tier.tiers.L2.byReason.attributeUntracked.calls, 1);
  assert.equal(tier.tiers.L2.byReason.domElementAllocation.calls, 1);
  assert.equal(tier.tiers.L2.byReason.structureMutation.calls, 2);
  assert.equal(tier.observerAddendum.hiddenAttributeMutations, 0);
  for (const t of ['L1', 'L2', 'L3']) {
    assert.equal(Number.isFinite(tier.tiers[t].calls), true);
    assert.equal(Number.isFinite(tier.tiers[t].shareOfCalls), true);
    assert.equal(Number.isFinite(tier.tiers[t].shareOfChanged), true);
  }
  const empty = classifyRuntime({ gameId: 'x', snapshot: null, attribution: null });
  assert.equal(empty.totals.wrappedCalls, 0);
  assert.equal(empty.conservation.callsConserved, true);
  assert.equal(empty.tiers.L1.shareOfCalls, 0);
  assert.doesNotThrow(() => JSON.stringify(empty));
});

test('recomputeTierSummary 从报告结构复算与保存结果一致', () => {
  const snapshot = fixtureSnapshot();
  const capture = {
    gameId: 'fixture-game',
    entry: 'game.html',
    pageUrlRelative: '/game.html',
    sitePathRelative: 'games/fixture-game/site/game.html',
    env: {
      browserName: 'chromium',
      browserVersion: 'test',
      playwrightVersion: 'test',
      executablePath: 'test',
      headless: true,
      userAgent: 'ua',
      viewport: { width: 390, height: 844 },
      devicePixelRatio: 1,
      gpu: { vendor: 'v', renderer: 'r' },
    },
    steps: [{ name: 'fixture-step', ok: true, detail: { ok: true }, durationMs: 12, delta: null }],
    pageErrors: { count: 0, samples: [] },
    consoleErrors: { count: 0, samples: [] },
    finalSnapshot: snapshot,
    samplingScope: { description: 'fixture' },
  };
  const report = buildRuntimeGameReport({ capture, m0aResults: fixtureResults, generatedAt: '2026-12-24' });
  assert.equal(report.schemaVersion, 'm0b-runtime-report/1');
  assert.equal(report.consistency.dataQualityOk, true);
  assert.equal(report.consistency.nonFinitePaths.length, 0);
  assert.equal(report.consistency.tierProblems.length, 0);
  assert.equal(report.consistency.tierCallsConserved, true);
  assert.equal(report.consistency.markupSamplesMatchCounterCalls, true);
  const recomputed = recomputeTierSummary(report);
  assert.deepEqual(recomputed, report.tierEstimate);
  assert.equal(report.samplingScope.timingClaim, 'none');
  assert.ok(report.samplingScope.disclaimer.some((s) => s.includes('不是计时')));
});
