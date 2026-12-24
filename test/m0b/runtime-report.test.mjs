import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildRuntimeMarkdown,
  fmtPct,
  recomputeAttributionFromReport,
  recomputeTierSummary,
  summarizeRafBuckets,
} from '../../tools/m0b/lib/report.mjs';
import { safeRatio } from '../../tools/m0b/lib/shape-attribution.mjs';
import { validateTierConservation } from '../../tools/m0b/lib/classify.mjs';

const auditRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const reportsDir = path.join(auditRoot, 'reports', 'm0b');
const m0aResultsPath = path.join(auditRoot, 'reports', 'm0a', 'm0a-results.json');

const toLf = (text) => text.replace(/\r\n?/g, '\n');
const readTextLf = (file) => toLf(fs.readFileSync(file, 'utf8'));

const m0aResults = JSON.parse(readTextLf(m0aResultsPath));

const REQUIRED_STEPS = {
  'clash-royale': [
    'title-stable',
    'open-deck',
    'deck-scroll-wheel',
    'deck-scroll-bottom',
    'deck-scroll-top',
    'hover-card',
    'remove-card',
    'add-card',
    'filter-spell',
    'filter-all',
    'preset-click',
    'start-battle',
    'battle-select-card',
    'battle-clear-selection',
    'battle-steady-sample',
    'battle-pause',
    'battle-resume',
    'return-title',
  ],
  boxhead: [
    'title-stable',
    'open-help-modal',
    'close-help-modal',
    'open-settings-modal',
    'settings-tab-game',
    'close-settings-modal',
    'open-scores-modal',
    'close-scores-modal',
    'enter-lobby',
    'lobby-toggle-adv',
    'start-game',
    'in-game-sample',
    'pause-game',
    'resume-game',
    'return-title',
  ],
};

function readReport(gameId) {
  const file = path.join(reportsDir, `runtime-${gameId}.json`);
  assert.ok(fs.existsSync(file), `missing generated report ${file}`);
  return { file, report: JSON.parse(readTextLf(file)) };
}

function assertAllNumbersFinite(value, at = '$', seen = { count: 0 }) {
  if (typeof value === 'number') {
    assert.equal(Number.isFinite(value), true, `non-finite number at ${at}: ${value}`);
    seen.count += 1;
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => assertAllNumbersFinite(v, `${at}[${i}]`, seen));
  } else if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) assertAllNumbersFinite(value[k], `${at}.${k}`, seen);
  }
  return seen.count;
}

for (const gameId of ['clash-royale', 'boxhead']) {
  test(`runtime-${gameId}.json 结构、槽位锁与复算一致性`, () => {
    const { file, report } = readReport(gameId);
    const raw = readTextLf(file);
    assert.equal(report.schemaVersion, 'm0b-runtime-report/1');
    assert.equal(report.generatedAt, '2026-12-24');
    assert.equal(report.game, gameId);
    assert.equal(report.page.relativeUrl, '/game.html');
    assert.equal(report.page.sitePath, `games/${gameId}/site/game.html`);
    assert.deepEqual(report.page.viewport, { width: 390, height: 844 });
    assert.equal(report.page.devicePixelRatio, 1);
    assert.equal(report.environment.headless, true);
    assert.equal(report.environment.browserName, 'chromium');
    assert.ok(report.environment.browserVersion && report.environment.browserVersion.length > 0);
    assert.ok(report.environment.playwrightVersion && report.environment.playwrightVersion.length > 0);
    assert.ok(report.environment.executablePath && report.environment.executablePath.length > 0);
    assert.ok(report.environment.gpu && typeof report.environment.gpu.renderer === 'string');
    assert.ok(report.environment.userAgent.includes('Chrome'));

    assert.ok(report.slot, 'slot lock metadata must be recorded in JSON');
    assert.match(report.slot.lockFile, /^slot-audit-m0b-runtime-dom-sampling-probe-/);
    assert.equal(report.slot.released, true);
    assert.equal(report.slot.releaseOk, true);
    assert.equal(report.slot.lockExistsAfterRelease, false);
    assert.equal(report.slot.chromeLockExistsWhenSlotAcquired, false);
    assert.equal(Number.isInteger(report.slot.chromeProcsAfter) && report.slot.chromeProcsAfter >= 0, true);
    assert.ok(Array.isArray(report.slot.activeSlotsAfterRelease));
    assert.equal(report.slot.activeSlotsAfterRelease.some((n) => n === report.slot.lockFile), false);

    assert.equal(report.samplingScope.timingClaim, 'none');
    assert.equal(report.samplingScope.flowOk, true);
    assert.ok(report.samplingScope.durationMs > 5000);
    assert.ok(report.samplingScope.caveats.length >= 5);
    assert.ok(report.samplingScope.disclaimer.some((s) => s.includes('不是计时')));
    assert.equal(raw.includes('"timingClaim": "none"'), true);

    assert.equal(report.errors.pageErrors.count, 0);
    assert.ok(Array.isArray(report.errors.consoleErrors.samples));
    assert.ok(Array.isArray(report.environment.networkErrors));

    const names = report.steps.map((s) => s.name);
    for (const req of REQUIRED_STEPS[gameId]) assert.ok(names.includes(req), `missing step ${req}`);
    for (const step of report.steps) {
      assert.equal(typeof step.ok, 'boolean');
      assert.ok(step.durationMs === null || (Number.isFinite(step.durationMs) && step.durationMs >= 0));
      assert.ok(step.delta && step.delta.counters, `step ${step.name} missing probe delta`);
      assert.equal(Number.isFinite(step.delta.counters.innerHTML.calls), true);
      assert.ok(new Date(step.startedAt).toString() !== 'Invalid Date');
    }
    assert.deepEqual(report.steps.filter((s) => !s.ok).map((s) => s.name), [], 'all sampled steps must pass in final report');
    const steady = report.steps.find((s) => s.name === (gameId === 'clash-royale' ? 'battle-steady-sample' : 'in-game-sample'));
    assert.ok(steady.durationMs >= 9000, `${steady.name} duration ${steady.durationMs} should cover >=10s window`);

    const rc = report.runtimeCapture;
    assert.deepEqual(rc.install.wrapErrors, []);
    assert.equal(rc.install.observerActive, true);
    for (const key of ['innerHTML', 'insertAdjacentHTML', 'createElement', 'appendChild', 'textContent', 'classListGetter', 'styleSetProperty', 'setAttribute', 'removeAttribute']) {
      assert.equal(rc.install.installed[key], true, `probe did not install ${key}`);
    }
    assert.ok(rc.counters.innerHTML.calls > 0);
    assert.equal(rc.markupSamples.length, rc.counters.innerHTML.calls + rc.counters.insertAdjacentHTML.calls);
    assert.equal(rc.ring.size, rc.markupSamples.length);
    assert.equal(rc.ring.overwritten, 0);
    assert.equal(rc.ring.textOmitted, 0);
    assert.ok(rc.meta && rc.meta.href.startsWith('http://127.0.0.1:'));
    assert.ok(rc.mutations.rafBuckets.length > 0);
    const rafSummary = summarizeRafBuckets(rc.mutations.rafBuckets);
    assert.equal(rafSummary.bucketCount, rc.mutations.rafBuckets.length);
    assert.equal(rafSummary.sum.markupWrites, rc.counters.innerHTML.calls + rc.counters.insertAdjacentHTML.calls);

    const attr = report.attribution;
    assert.equal(attr.totals.capturedMarkupWrites, rc.markupSamples.length);
    assert.equal(attr.totals.parseableWrites + attr.totals.unparseableWrites, attr.totals.capturedMarkupWrites);
    assert.equal(attr.recordAttribution.length, rc.markupSamples.length);
    const sumTierWrites = Object.values(attr.tierCounts).reduce((acc, t) => acc + t.writes, 0);
    const sumTierNodes = Object.values(attr.tierCounts).reduce((acc, t) => acc + t.nodes, 0);
    assert.equal(sumTierWrites, attr.totals.parseableWrites);
    assert.equal(sumTierNodes, attr.totals.parsedElementNodes);
    assert.equal(attr.coverage.exactComponent.nodes, attr.tierCounts.exactComponent.nodes);
    assert.equal(attr.coverage.componentMatched.nodes, attr.tierCounts.exactComponent.nodes + attr.tierCounts.componentExtension.nodes);
    assert.equal(attr.coverage.anyTemplateMatched.nodes, attr.totals.parsedElementNodes - attr.tierCounts.unmatched.nodes);
    assert.equal(attr.coverage.unmatched.nodes, attr.tierCounts.unmatched.nodes);
    assert.equal(attr.coverage.componentMatched.nodeShare, safeRatio(attr.coverage.componentMatched.nodes, attr.totals.parsedElementNodes));
    assert.equal(attr.coverage.unparseable.writeShare, safeRatio(attr.totals.unparseableWrites, attr.totals.capturedMarkupWrites));
    assert.equal(attr.ringCoverage.capturedAllMarkupCalls, true);
    assert.equal(attr.m0aIndexGameId, gameId);
    assert.equal(attr.m0aIndexComplete, true);
    assert.ok(attr.templateGroups.length > 0);
    assert.ok(attr.runtimeShapes.length > 0);
    assert.equal(attr.templateGroups.reduce((acc, g) => acc + g.runtimeInstances, 0), attr.coverage.componentMatched.writes);
    assert.equal(attr.templateGroups.reduce((acc, g) => acc + g.runtimeNodes, 0), attr.coverage.componentMatched.nodes);
    const recomputedAttr = recomputeAttributionFromReport(report, m0aResults);
    assert.deepEqual(recomputedAttr, attr, 'attribution must be recomputable from report JSON + M0a results');

    const tier = report.tierEstimate;
    assert.equal(tier.label, '【估算】');
    assert.equal(tier.conservation.callsConserved, true);
    assert.equal(tier.conservation.changedConserved, true);
    assert.deepEqual(validateTierConservation(tier), []);
    assert.equal(tier.totals.wrappedCalls, tier.totals.classifiedCalls);
    assert.equal(tier.totals.wrappedChanged, tier.totals.classifiedChanged);
    assert.equal(tier.totals.l1Calls + tier.totals.l2Calls + tier.totals.l3Calls, tier.totals.wrappedCalls);
    assert.deepEqual(recomputeTierSummary(report), tier, 'tier estimate must be recomputable from report JSON');

    assert.ok(Array.isArray(report.knownFlowEvidence) && report.knownFlowEvidence.length >= 2);
    for (const ev of report.knownFlowEvidence) {
      assert.ok(ev.id && ev.evidenceTag && Array.isArray(ev.sourceRefs) && ev.sourceRefs.length > 0);
      assert.ok(ev.measured && typeof ev.measured === 'object', `known flow evidence ${ev.id} missing measured counts`);
    }

    assert.equal(report.consistency.dataQualityOk, true);
    assert.equal(report.consistency.ringCapturedAllMarkupCalls, true);
    assert.equal(report.consistency.markupSamplesMatchCounterCalls, true);
    assert.equal(report.consistency.attributionTierWritesConserved, true);
    assert.equal(report.consistency.attributionTierNodesConserved, true);
    assert.deepEqual(report.consistency.tierProblems, []);
    assert.deepEqual(report.consistency.nonFinitePaths, []);
    assertAllNumbersFinite(report);

    if (gameId === 'clash-royale') {
      const flow = report.knownFlowEvidence.find((e) => e.id === 'battle-hud-per-frame');
      assert.ok(flow.measured.pCalls > 500, `expected many --p writes in 10s battle, got ${flow.measured.pCalls}`);
      assert.ok(flow.measured.textContentCalls > 500);
      assert.ok(flow.measured.inferredGameFramesFromTenPWrites >= 300);
      assert.equal(flow.measured.pPerInferredFrame, 10);
      assert.equal(flow.measured.textContentPerInferredFrame, 4);
      assert.ok(flow.measured.classListPerInferredFrame >= 8.9 && flow.measured.classListPerInferredFrame <= 9.1);
      assert.equal(flow.measured.textContentChanged <= flow.measured.textContentCalls, true);
      assert.equal(flow.measured.pChanged <= flow.measured.pCalls, true);
      assert.ok(flow.measured.pChanged < flow.measured.pCalls * 0.2, 'most --p writes should be same-value no-ops');
      assert.ok(rc.styleSetProperty.byProp['--p'].calls > 0);
      assert.ok(rc.textContent.byTarget['b#timer'] || rc.textContent.byTarget['b#timer']);
      assert.ok(rc.mutations.attributeNames.hidden > 0);
      assert.ok(report.knownFlowEvidence.find((e) => e.id === 'open-deck-double-render').measured.innerHTMLCalls > 20);
    } else {
      const flow = report.knownFlowEvidence.find((e) => e.id === 'in-game-hud-and-pointer');
      assert.ok(flow.measured.textContentCalls > 0);
      assert.ok(flow.measured.styleAttributeMutations > 0, 'pointermove el.cross.style.transform should surface as style attribute mutations');
      const menu = report.knownFlowEvidence.find((e) => e.id === 'menu-dom-build');
      assert.ok(menu.measured.innerHTMLCalls >= 50, `menu build innerHTMLCalls=${menu.measured.innerHTMLCalls}`);
      assert.ok(menu.measured.createElementCalls >= 60);
      assert.ok(menu.measured.appendChildCalls >= 40);
      const modals = report.knownFlowEvidence.find((e) => e.id === 'settings-scores-modals');
      assert.ok(modals.measured.createElementCalls >= 60);
      assert.ok(modals.measured.appendChildCalls >= 60);
      assert.ok(report.runtimeCapture.initialSnapshotLight);
    }
  });
}

test('reports/m0b/M0B-RUNTIME-REPORT.md 与 JSON 数字一致且不含计时达标声明', () => {
  const mdPath = path.join(reportsDir, 'M0B-RUNTIME-REPORT.md');
  assert.ok(fs.existsSync(mdPath), 'missing M0B-RUNTIME-REPORT.md');
  const md = readTextLf(mdPath);
  assert.ok(md.includes('# M0b 运行时 DOM 采样与 M0a 模板覆盖复核报告'));
  assert.ok(md.includes('不是计时 benchmark'));
  assert.ok(md.includes('【估算】'));
  assert.ok(md.includes('`clash-royale`'));
  assert.ok(md.includes('`boxhead`'));
  assert.equal(md.includes('windowValid=true'), false, 'must not claim a valid timing window');
  assert.equal(/\b\d+(\.\d+)?\s*fps\b/i.test(md), false, 'must not report FPS');
  assert.equal(/\bframeMs\s*[=:]\s*\d/.test(md), false, 'must not report frameMs');
  for (const gameId of ['clash-royale', 'boxhead']) {
    const { report } = readReport(gameId);
    assert.ok(md.includes(`## 游戏：\`${gameId}\``));
    assert.ok(md.includes(fmtPct(report.attribution.coverage.componentMatched.nodeShare)), `MD missing componentMatched nodeShare for ${gameId}`);
    assert.ok(md.includes(`\`${report.slot.lockFile}\``) || md.includes('slot-audit-m0b-runtime-dom-sampling-probe'), 'MD should record slot lock file');
    assert.ok(md.includes('lockExistsAfterRelease'));
  }
  const reports = ['clash-royale', 'boxhead'].map((g) => readReport(g).report);
  const rebuilt = buildRuntimeMarkdown(reports, {
    generatedAt: reports[0].generatedAt,
    slot: reports[0].slot,
  });
  assert.equal(md.trimEnd(), rebuilt.trimEnd(), 'MD must be deterministically rebuildable from JSON');
});
