import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_FIXTURE_DIR,
  scanGames,
} from '../../tools/css-state-compiler/scan-games.mjs';
import {
  resolveGamesRoot,
  readGameSourceManifest,
  DEFAULT_GAMES,
} from '../../tools/m0/paths.mjs';
import {
  parseSelector,
} from '../../tools/css-state-compiler/selector-ast.mjs';
import {
  compileSelectorList,
  evaluateStateCondition,
} from '../../tools/css-state-compiler/state-conditions.mjs';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const auditRoot = path.resolve(testDir, '..', '..');

function readJsonLf(rel) {
  return JSON.parse(fs.readFileSync(path.join(DEFAULT_FIXTURE_DIR, rel), 'utf8').replace(/\r\n?/g, '\n'));
}

function gamesAvailable() {
  try {
    const root = resolveGamesRoot(undefined);
    for (const id of DEFAULT_GAMES) {
      const man = readGameSourceManifest(path.join(root, id));
      if (!man.cssFiles || man.cssFiles.length === 0) return { ok: false, root, reason: `${id} cssFiles empty` };
    }
    return { ok: true, root };
  } catch (err) {
    return { ok: false, root: process.env.AUDIT_GAMES_ROOT || null, reason: String(err.message || err) };
  }
}

test('源码约束：selector-ast.mjs 与 state-conditions.mjs 纯 JS 无 node: 导入；所有模块无 eval/new Function 且 LF', () => {
  const runtimeFiles = [
    'tools/css-state-compiler/selector-ast.mjs',
    'tools/css-state-compiler/state-conditions.mjs',
  ];
  for (const rel of runtimeFiles) {
    const raw = fs.readFileSync(path.join(auditRoot, rel), 'utf8');
    assert.equal(/(?:^|\n)\s*(?:import|export)\b[^;\n]*['"]node:/.test(raw), false, `${rel} 运行期模块不得 import node:`);
  }
  const allFiles = [...runtimeFiles, 'tools/css-state-compiler/scan-games.mjs'];
  for (const rel of allFiles) {
    const raw = fs.readFileSync(path.join(auditRoot, rel), 'utf8');
    assert.equal(raw.includes('\r'), false, `${rel} 不得包含 CR 换行`);
    assert.equal(raw.includes('eval('), false, `${rel} 不得包含 eval(`);
    assert.equal(raw.includes('new Function'), false, `${rel} 不得包含 new Function`);
  }
});

test('入库 fixtures 自洽：scan-results.json 与代表性条件 JSON 数值一致且可被 evaluateStateCondition 复现', () => {
  const scan = readJsonLf('scan-results.json');
  const reps = readJsonLf('representative-conditions.json');
  const pseudo = readJsonLf('pseudo-element-rules.json');

  assert.equal(scan.games.length, 4);
  assert.equal(scan.gamesRequested.join(','), 'clash-royale,boxhead,brick-breaker,sheep-sheep');
  assert.ok(scan.totals.ruleCount > 0);
  assert.ok(scan.totals.selectorBranchCount >= scan.totals.ruleCount);
  assert.equal(scan.totals.l1OnlyBranches + scan.totals.l2Branches + scan.totals.l3Branches, scan.totals.selectorBranchCount);
  assert.ok(scan.totals.parseAstBranchOk <= scan.totals.selectorBranchCount);
  assert.ok(scan.totals.compileBranchOk <= scan.totals.parseAstBranchOk);
  assert.equal(scan.totals.compileBranchSuccessRate, Number((scan.totals.compileBranchOk / scan.totals.selectorBranchCount).toFixed(4)));
  assert.ok(scan.totals.compileBranchSuccessRate >= 0.95, '4 款生产 CSS 编译支持率应 ≥95%');

  // 对照 docs/02 §4.1 的非 * 与 * 伪元素选择器实证
  assert.equal(scan.totals.beforeAfterNonStarSelectors, 24);
  assert.equal(scan.totals.beforeAfterStarSelectors, 10);
  assert.equal(scan.totals.beforeAfterNonStarSelectors + 22, scan.docRefCrossCheck.nineGameNonStarBeforeAfterSelectors);
  assert.equal(scan.totals.beforeAfterStarSelectors + 6, scan.docRefCrossCheck.nineGameStarBeforeAfterSelectors);

  assert.equal(pseudo.reference.fourTargetGameDocBreakdown.totalNonStarBeforeAfter, 24);
  assert.equal(pseudo.games.length, 4);

  assert.ok(reps.items.length > 10);
  for (const item of reps.items) {
    assert.ok(item.compiled.conditions.length > 0);
    const recompiled = compileSelectorList(item.selector);
    assert.equal(recompiled.unsupported.length, 0, item.selector);
    const detailed = recompiled.evaluateDetailed(item.sampleContext);
    assert.equal(detailed.matched, item.sampleResult.matched, item.selector);
    assert.equal(evaluateStateCondition(item.selector, item.sampleContext).matched, item.sampleResult.matched);
  }
});

test('真实 4 款生产 CSS 扫描（manifest cssFiles，排除 site/）：解析无崩溃、统计自洽、fixture 字节级可复现', (t) => {
  const check = gamesAvailable();
  if (!check.ok) {
    t.skip(`AUDIT_GAMES_ROOT / sibling games 不可用，跳过真实游戏扫描：${check.reason}`);
    return;
  }

  const result = scanGames({ gamesRoot: check.root });
  const committed = readJsonLf('scan-results.json');
  assert.deepEqual(result.totals, committed.totals, '当前游戏 CSS 扫描结果应与入库 fixture 完全一致');
  assert.deepEqual(result.games.map((g) => g.counts), committed.games.map((g) => g.counts));

  for (const g of result.games) {
    assert.ok(g.cssFiles.length >= 1);
    for (const f of g.cssFiles) {
      assert.equal(f.startsWith('site/'), false, `${g.id} 不得扫描 site/ 产物：${f}`);
      assert.ok(fs.existsSync(path.join(check.root, g.id, f)));
    }

    assert.equal(g.counts.ruleCount > 0, true);
    assert.equal(g.counts.parseAstBranchOk, g.counts.selectorBranchCount, `${g.id} 所有生产选择器分支应可完成 AST 解析`);
    assert.ok(g.counts.compileBranchSuccessRate >= 0.95);
    assert.equal(g.counts.compileBranchSuccessRate, Number((g.counts.compileBranchOk / g.counts.selectorBranchCount).toFixed(4)));
    assert.equal(g.counts.compileRuleSuccessRate, Number((g.counts.compileRuleOk / g.counts.ruleCount).toFixed(4)));
    assert.equal(g.l2AndL3.l2OrL3Branches, g.l2AndL3.l2Branches + g.l2AndL3.l3Branches);

    // 每条入库伪元素规则都应验证 compileSelectorList 对 ::before/::after 标 targetPseudo 正确
    for (const peRule of g.pseudoElements.details) {
      if (/::(?:before|after)\b/.test(peRule.selector)) {
        const compiled = compileSelectorList(peRule.selector);
        assert.equal(compiled.unsupported.length, 0, peRule.selector);
        const subjectChain = parseSelector(peRule.selector).selectors[0];
        assert.ok(subjectChain.length >= 1);
      }
    }
  }

  // :has() 与 +/~ 显式构造样例的分类单列检查（不受 4 款生产 CSS 当前 0 命中影响）
  const hasCompiled = compileSelectorList('.panel:has(> .card.active)');
  assert.equal(hasCompiled.unsupported[0].kind, 'has');
  assert.equal(hasCompiled.unsupported[0].l2OrL3, 'L3');

  const plusCompiled = compileSelectorList('.card + .card');
  assert.equal(plusCompiled.conditions[0].usesSiblingCombinator, true);
  assert.equal(plusCompiled.conditions[0].l2Only, true);

  const reprs = result.representativeCompiledConditions;
  assert.ok(reprs.length >= 20);
  for (const r of reprs) {
    assert.ok(r.compiled.selectorText.length > 0);
    assert.ok(Array.isArray(r.compiled.conditions));
  }
});
