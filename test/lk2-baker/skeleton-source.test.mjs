import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import {
  DEFAULT_AUDIT_ROOT,
  extractM0aTemplateSkeletons,
  loadM0aReportLf,
  loadTyporaRuntimeModules,
  resolveGamesRootForBaker,
  resolveTyporaRootForBaker,
} from '../../tools/lk2-baker/bake-lk2-node.mjs';
import { createGameStyleEnvironment, computeSkeletonInitialStyles } from '../../tools/lk2-baker/style-resolver.mjs';
import { planTemplateBake } from '../../tools/lk2-baker/bake-lk2.mjs';

test('M0a + real game HTML/CSS extraction recovers all 45 template skeletons and resolves initial LK2 styles', async (t) => {
  const typoraRoot = resolveTyporaRootForBaker({ auditRoot: DEFAULT_AUDIT_ROOT });
  const gamesRoot = resolveGamesRootForBaker({ auditRoot: DEFAULT_AUDIT_ROOT });
  if (!typoraRoot || !gamesRoot) {
    t.skip('external typora-wt-audit and/or games root unavailable (set AUDIT_TYPORA_ROOT / AUDIT_GAMES_ROOT)');
    return;
  }
  const { report } = loadM0aReportLf(path.join(DEFAULT_AUDIT_ROOT, 'reports', 'm0a', 'm0a-results.json'));
  const tm = await loadTyporaRuntimeModules(typoraRoot);
  const extracted = extractM0aTemplateSkeletons(report, gamesRoot);
  assert.equal(extracted.missing.length, 0);
  assert.equal(extracted.games.length, 4);
  assert.equal(extracted.games.map((g) => g.matchedTemplateCount).reduce((a, b) => a + b, 0), 45);

  for (const g of extracted.games) {
    assert.ok(g.templates.length > 0);
    const env = createGameStyleEnvironment({
      gameDir: g.gameDir,
      gameId: g.gameId,
      typoraModules: tm,
      viewport: { width: 390, height: 844, dpr: 1 },
      manifest: g.manifest,
    });
    for (const tdesc of g.templates) {
      assert.equal(tdesc.skeleton.elementRecords.length, tdesc.skeletonElementCount);
      for (const rec of tdesc.skeleton.elementRecords) {
        if (rec.parentIndex >= 0) assert.ok(rec.parentIndex < rec.index, 'parent precedes child');
      }
    }
    // Check one representative template's initial styles resolve to real non-empty computed properties.
    const first = g.templates[0];
    const sk = {
      tree: first.skeleton.tree,
      elementRecords: first.skeleton.elementRecords,
    };
    const pseudoFrag = {
      hostContexts: first.hostContexts,
      exprs: first.exprContexts.map((e, i) => ({ expr: `e${i}`, context: e.context })),
    };
    const styleRes = computeSkeletonInitialStyles(env, sk, pseudoFrag, { slotCounts: first.slotCounts, variationEvidence: [] });
    assert.equal(styleRes.layouts.length, first.skeletonElementCount);
    for (const l of styleRes.layouts) {
      assert.ok(l.style && typeof l.style === 'object');
      assert.ok(typeof l.style.display === 'string' && l.style.display.length > 0);
      assert.ok(l.textBundle && typeof l.textBundle === 'object');
    }
    const plan = planTemplateBake({
      templateSourceId: first.templateSourceId,
      variantKey: first.variantKey,
      gameId: g.gameId,
      frameIndex: 0,
      nodes: sk.elementRecords.map((r) => ({
        parentLocalIndex: r.parentIndex < 0 ? null : r.parentIndex,
        tag: r.tag,
        staticClasses: r.staticClasses,
      })),
      layouts: styleRes.layouts,
    }, { viewport: { width: 390, height: 844, dpr: 1 } });
    assert.equal(plan.frame.slots.length, first.skeletonElementCount);
    assert.ok(plan.frame.bytes.byteLength > 24);
  }
});
