import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildRootCauseFindings } from '../../tools/dom-p0-verify/findings.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(HERE, '..', '..');
const RESULTS_JSON_PATH = path.join(AUDIT_ROOT, 'reports', 'dom-p0', 'dom-p0-results.json');
const FINDINGS_MJS_PATH = path.join(AUDIT_ROOT, 'tools', 'dom-p0-verify', 'findings.mjs');

const PURE = 'pure-js-bridge-core';
const DOM = 'bridge-over-dom-adapter';

function readCommittedReport() {
  return JSON.parse(fs.readFileSync(RESULTS_JSON_PATH, 'utf8').replace(/\r\n?/g, '\n'));
}

function mkMismatch(caseId, armMode) {
  return {
    caseId,
    armMode,
    category: 'classlist',
    title: caseId,
    compareMo: true,
    diffs: [{ path: '$.x', expected: 'a', actual: 'b' }],
    reproPlan: [{ op: 'snapshot' }],
    chromeTraceExcerpt: { events: [], finalDom: { outerHTML: '<div></div>' }, moBatches: [] },
    bridgeTraceExcerpt: { events: [], finalDom: { outerHTML: '<div></div>' }, moBatches: [] },
  };
}

function findById(findings, id) {
  return findings.find((f) => f.id === id);
}

test('M386 committed report (M365 rerun): pure-js 146/146 with zero mismatches; the 7 residuals are dom-adapter-only and rebuild into D-ATTR-01/D-CL-01/D-HTML-05', () => {
  const report = readCommittedReport();
  assert.equal(report.stats.arms[PURE].pass, 146);
  assert.equal(report.stats.arms[PURE].fail, 0);
  assert.equal(report.stats.arms[DOM].pass, 139);
  assert.equal(report.stats.arms[DOM].fail, 7);
  assert.equal(report.mismatchList.length, 7);
  assert.ok(report.mismatchList.every((m) => m.armMode === DOM), 'all 7 committed mismatches must be bridge-over-dom-adapter only');
  assert.deepEqual(
    report.mismatchList.map((m) => m.caseId).sort(),
    ['cl-004', 'cl-005', 'cl-012', 'cl-013', 'cl-014', 'cl-017', 'html-026'],
  );

  // Rebuilding findings from the committed mismatch list must reproduce the
  // committed classification exactly (ids, arms, cases) — this task changes
  // prose only, never the match/classification logic.
  const rebuilt = buildRootCauseFindings(report.mismatchList, { caseResults: report.caseResults });
  assert.deepEqual(rebuilt.map((f) => f.id), ['D-ATTR-01', 'D-CL-01', 'D-HTML-05']);
  assert.deepEqual(rebuilt.map((f) => f.id), report.findings.map((f) => f.id));
  const expected = {
    'D-ATTR-01': ['cl-005', 'cl-012', 'cl-013'],
    'D-CL-01': ['cl-004', 'cl-014', 'cl-017'],
    'D-HTML-05': ['html-026'],
  };
  for (const [id, cases] of Object.entries(expected)) {
    const f = findById(rebuilt, id);
    assert.ok(f, `${id} must be rebuilt from committed mismatchList`);
    assert.deepEqual(f.affectedArmModes, [DOM], `${id} affectedArmModes must be dom-adapter only`);
    assert.deepEqual(f.affectedCaseIds, cases, `${id} affectedCaseIds`);
    assert.deepEqual(f.caseIdsByArm[DOM], cases, `${id} caseIdsByArm[${DOM}]`);
    assert.equal(f.caseIdsByArm[PURE], undefined, `${id} must not claim pure-js cases`);
    assert.equal(f.mismatchCount, cases.length, `${id} mismatchCount`);
    assert.deepEqual(
      f.affectedPairs,
      cases.map((c) => `${DOM}::${c}`).sort(),
      `${id} affectedPairs must be dom-adapter only`,
    );
    const committed = report.findings.find((x) => x.id === id);
    assert.deepEqual(f.affectedArmModes, committed.affectedArmModes, `${id} arms must match committed report`);
    assert.deepEqual(f.affectedCaseIds, committed.affectedCaseIds, `${id} cases must match committed report`);
  }
});

test('M386 dom-only hits are titled as pre-existing dom-adapter residuals, never as pure-js/M348 regressions', () => {
  const report = readCommittedReport();
  const rebuilt = buildRootCauseFindings(report.mismatchList, { caseResults: report.caseResults });
  for (const id of ['D-ATTR-01', 'D-CL-01', 'D-HTML-05']) {
    const f = findById(rebuilt, id);
    assert.ok(f, `${id} must exist`);
    assert.ok(f.title.includes('既有残余'), `${id} title must call dom-only hits 既有残余, got: ${f.title}`);
    assert.ok(f.title.includes('pure-js'), `${id} title must name the pure-js arm semantics`);
    assert.ok(f.title.includes('bridge-over-dom-adapter') || f.title.includes('dom-adapter'), `${id} title must name the dom-adapter arm`);
    assert.ok(!f.title.includes('（M348 修复后回归'), `${id} title must no longer assert an unconditional M348 regression: ${f.title}`);
    assert.ok(f.rootCause.includes('既有残余'), `${id} rootCause must distinguish dom-only hits as residuals`);
    assert.ok(f.rootCause.includes('不宣称 pure-js 回归'), `${id} rootCause must explicitly deny a pure-js regression reading`);
    assert.ok(f.rootCause.includes('bridge-over-dom-adapter'), `${id} rootCause must name the affected arm`);
    assert.ok(f.rootCause.includes('146/146'), `${id} rootCause must anchor on the M365 pure-js 146/146 rerun`);
    assert.ok(f.suggestedFix.includes('dom-storage-adapter'), `${id} suggestedFix must point at the dom storage adapter`);
    assert.ok(f.suggestedFix.includes('bridge-backends'), `${id} suggestedFix must point at bridge-backends`);
    assert.ok(!f.suggestedFix.startsWith('检查 `value-guards`'), `${id} dom-only suggestedFix must not lead with the pure-js value-guards probe`);
    assert.ok(!f.rootCause.includes('命中即 M348 回归'), `${id} rootCause must not reclassify a dom-only hit as an M348 regression`);
    assert.ok(f.rootCause.includes('纯 JS 臂通过'), `${id} rootCause must state that the pure-js arm passed for a dom-only hit`);
    assert.ok(f.suggestedFix.includes('不要按 pure-js 回归处理'), `${id} suggestedFix must forbid handling a dom-only hit as a pure-js regression`);
  }
  // D-ATTR-01 dom-only prose must name the MO-batch residual mechanism;
  // D-CL-01 dom-only prose must name the class-raw mechanism;
  // D-HTML-05 dom-only prose must name the CSSOM mechanism.
  assert.ok(findById(rebuilt, 'D-ATTR-01').rootCause.includes('重复 MO 批次'), 'D-ATTR-01 must name duplicate MO batches');
  assert.ok(findById(rebuilt, 'D-CL-01').rootCause.includes('class 原文'), 'D-CL-01 must name class-raw handling');
  assert.ok(findById(rebuilt, 'D-HTML-05').rootCause.includes('CSSOM'), 'D-HTML-05 must name CSSOM serialization');
});

test('M386 pure-only hits keep the M348/post-M348 regression probe semantics (synthetic mismatches)', () => {
  const pureAttr = buildRootCauseFindings([mkMismatch('cl-005', PURE)]);
  const attr = findById(pureAttr, 'D-ATTR-01');
  assert.ok(attr, 'pure-only cl-005 must still match D-ATTR-01');
  assert.deepEqual(attr.affectedArmModes, [PURE]);
  assert.ok(attr.rootCause.includes('M348/M348 后回归探测'), 'pure-only D-ATTR-01 rootCause must keep regression-probe wording');
  assert.ok(attr.rootCause.includes('pure-mo'), 'pure-only D-ATTR-01 rootCause must name pure-mo');
  assert.ok(attr.suggestedFix.startsWith('【pure-js 臂】'), 'pure-only D-ATTR-01 suggestedFix must lead with the pure-js probe');
  assert.ok(attr.suggestedFix.includes('value-guards'), 'pure-only D-ATTR-01 suggestedFix must name value-guards');
  assert.ok(attr.title.includes('pure-js 臂命中=M348/M348 后回归'), `D-ATTR-01 title must scope the regression claim to the pure-js arm: ${attr.title}`);

  const pureCl = buildRootCauseFindings([mkMismatch('cl-004', PURE)]);
  const cl = findById(pureCl, 'D-CL-01');
  assert.ok(cl, 'pure-only cl-004 must still match D-CL-01');
  assert.deepEqual(cl.affectedArmModes, [PURE]);
  assert.ok(cl.rootCause.includes('M348/M348 后回归探测'), 'pure-only D-CL-01 rootCause must keep regression-probe wording');
  assert.ok(cl.rootCause.includes('_classAttr'), 'pure-only D-CL-01 rootCause must name _classAttr');
  assert.ok(cl.suggestedFix.startsWith('【pure-js 臂】'), 'pure-only D-CL-01 suggestedFix must lead with the pure-js probe');

  const pureHtml = buildRootCauseFindings([mkMismatch('html-026', PURE)]);
  const html = findById(pureHtml, 'D-HTML-05');
  assert.ok(html, 'pure-only html-026 must still match D-HTML-05');
  assert.deepEqual(html.affectedArmModes, [PURE]);
  assert.ok(html.rootCause.includes('不能直接归因于 CSSOM'), 'pure-only D-HTML-05 must not blindly attribute a pure-js hit to CSSOM');
  assert.ok(html.suggestedFix.includes('不要归因于原生 CSSOM'), 'pure-only D-HTML-05 suggestedFix must refuse the CSSOM attribution for the pure arm');
});

test('M386 both-arm hits keep the regression probe and add the dom-adapter residual branch', () => {
  const both = buildRootCauseFindings([mkMismatch('cl-005', PURE), mkMismatch('cl-005', DOM)]);
  const attr = findById(both, 'D-ATTR-01');
  assert.ok(attr, 'both-arm cl-005 must match D-ATTR-01');
  assert.deepEqual(attr.affectedArmModes, [PURE, DOM]);
  assert.equal(attr.mismatchCount, 2);
  assert.ok(attr.rootCause.includes('M348/M348 后回归探测'), 'both-arm rootCause must keep the regression probe');
  assert.ok(attr.rootCause.includes('DOM 存储适配臂同时命中'), 'both-arm rootCause must discuss the dom-adapter branch');
  assert.ok(attr.suggestedFix.includes('【pure-js 臂】'), 'both-arm suggestedFix must keep the pure-js probe');
  assert.ok(attr.suggestedFix.includes('【dom-adapter 臂】'), 'both-arm suggestedFix must add the dom-adapter probe');

  const bothCl = buildRootCauseFindings([mkMismatch('cl-004', PURE), mkMismatch('cl-004', DOM)]);
  const cl = findById(bothCl, 'D-CL-01');
  assert.ok(cl, 'both-arm cl-004 must match D-CL-01');
  assert.deepEqual(cl.affectedArmModes, [PURE, DOM]);
  assert.ok(cl.suggestedFix.includes('【dom-adapter 臂】'), 'both-arm D-CL-01 suggestedFix must add the dom-adapter probe');

  const bothHtml = buildRootCauseFindings([mkMismatch('html-026', PURE), mkMismatch('html-026', DOM)]);
  const html = findById(bothHtml, 'D-HTML-05');
  assert.ok(html, 'both-arm html-026 must match D-HTML-05');
  assert.deepEqual(html.affectedArmModes, [PURE, DOM]);
  assert.ok(html.suggestedFix.includes('拆开处理'), 'both-arm D-HTML-05 suggestedFix must split the two arms');
});

test('M386 catalog source carries no unconditional M348-regression titles and keeps arm-aware explain callbacks', () => {
  const src = fs.readFileSync(FINDINGS_MJS_PATH, 'utf8').replace(/\r\n?/g, '\n');
  // The two pre-M386 titles asserted a regression for every hit, arm-blind.
  assert.ok(!src.includes('（M348 修复后回归）'), 'source must not keep the unconditional D-ATTR-01 title suffix');
  assert.ok(!src.includes('（M348 修复后回归：'), 'source must not keep the unconditional D-CL-01 title suffix');
  // Arm-aware prose branches must exist for all three rules.
  for (const needle of ['既有残余', 'M348/M348 后回归探测', 'dom-storage-adapter', '不宣称 pure-js 回归']) {
    assert.ok(src.includes(needle), `findings.mjs must contain arm-distinguishing prose: ${needle}`);
  }
  // Classification logic untouched: same case lists drive the three rules.
  for (const id of ['ds-014', 'cl-005', 'cl-012', 'cl-013', 'geo-008', 'cl-004', 'cl-014', 'cl-017', 'html-026']) {
    assert.ok(src.includes(`'${id}'`), `findings.mjs must keep ${id} in a catalog rule`);
  }
});

test('M386 edge inputs stay honest: empty mismatch list yields no findings; pure-js 146/146 yields no findings', () => {
  assert.deepEqual(buildRootCauseFindings([]), [], 'empty input must yield no findings');
  assert.deepEqual(buildRootCauseFindings(null), [], 'null input must yield no findings');
  assert.deepEqual(buildRootCauseFindings(undefined), [], 'undefined input must yield no findings');
  const report = readCommittedReport();
  const pureOnly = report.mismatchList.filter((m) => m.armMode === PURE);
  assert.deepEqual(pureOnly, [], 'committed report must contain zero pure-js mismatches (146/146)');
  assert.deepEqual(buildRootCauseFindings(pureOnly, { caseResults: report.caseResults }), [], 'zero pure-js mismatches must yield zero findings (no false REPORT)');
});
