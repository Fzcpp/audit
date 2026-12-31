// M467: ES2018 wx source hygiene sweep over the runtime modules that
// previously carried ES2019+ builtin references (globalThis, trimEnd,
// trimStart, matchAll, flatMap, Promise.allSettled, Object.fromEntries).
// The retired render-plan.mjs monolith (M482 S5-D2) is covered through its
// surviving render-plan-* partition modules. Verifies the wx source scan
// (tools/wx-ir-audit/check-wx-sources.mjs) reports zero no-es2019-builtins
// violations on each swept file and that the replacements stay LF-only code.
// Evidence layer: static-source-scan only (no wx runtime / L3 / L4 claims).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RULE_INFO,
  checkWxSources,
  scanCodeMask,
  scanSourceText,
} from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const RULE = 'no-es2019-builtins';

const SWEPT_FILES = [
  'src/air-assembly/css-text.mjs',
  'src/air-assembly/svg-resources.mjs',
  'src/air-contracts/side-records.mjs',
  'src/air-contracts/style-side-tables-core.mjs',
  'src/air-input/hit-core-adapter.mjs',
  'src/air-runtime/render-anomaly-probe.mjs',
  'src/air-runtime/render-plan-core.mjs',
  'src/air-runtime/render-plan-anim-records.mjs',
  'src/air-runtime/render-plan-base.mjs',
  'src/air-runtime/render-plan-pack.mjs',
  'src/air-runtime/render-plan-pseudo.mjs',
  'src/air-runtime/render-plan-style.mjs',
  'src/air-runtime/render-plan-view.mjs',
  'src/air-runtime/runtime.mjs',
  'src/air-style/style-record-v2-emit.mjs',
  'src/air-style/table-style.mjs',
  'src/air-style/values.mjs',
  'src/air-texture/image-registry.mjs',
  'src/air-texture/image-resource-uploader.mjs',
  'src/air-vnode/document.mjs',
];

const REMOVED_CODE_TOKENS = [
  'globalThis',
  'Object.fromEntries',
  'Promise.allSettled',
  '.trimEnd(',
  '.trimStart(',
  '.matchAll(',
  '.flatMap(',
];

test('M467 swept src modules are clean under the wx source scan (zero no-es2019-builtins violations)', () => {
  const inputs = SWEPT_FILES.map((rel) => path.join(AUDIT_ROOT, rel));
  const report = checkWxSources({ inputs, cwd: AUDIT_ROOT });
  assert.equal(report.filesScanned, SWEPT_FILES.length);
  assert.equal(report.filesAstParsed, SWEPT_FILES.length, 'all swept files must parse as full ASTs');
  assert.equal(report.parseFallbackCount, 0);
  assert.equal(report.errorCount, 0, JSON.stringify(report.violations, null, 2));
  assert.equal(report.warnCount, 0, JSON.stringify(report.violations, null, 2));
  assert.deepEqual(report.violations, []);
  assert.equal(report.pass, true);
  assert.equal(report.summaryByRule[RULE], 0);
  for (const rule of RULE_INFO) {
    assert.equal(report.summaryByRule[rule.rule], 0, `${rule.rule} must stay clean on the swept modules`);
  }

  for (const rel of SWEPT_FILES) {
    const source = fs.readFileSync(path.join(AUDIT_ROOT, rel), 'utf8');
    assert.deepEqual(scanSourceText(source, rel), [], `${rel}: scanSourceText must report zero violations`);
    assert.equal(source.includes('\r'), false, `${rel}: must use LF line endings`);
    const code = scanCodeMask(source);
    for (const token of REMOVED_CODE_TOKENS) {
      assert.equal(code.includes(token), false, `${rel}: code tokens must not reference ${token}`);
    }
  }
});

test('M467 scanner positive controls still flag every removed ES2019+ construct', () => {
  const probes = [
    ['const g = globalThis;', 'probe-global.mjs'],
    ['const x = "a ".trimEnd();', 'probe-trim-end.mjs'],
    ['const x = " a".trimStart();', 'probe-trim-start.mjs'],
    ['const o = Object.fromEntries([]);', 'probe-from-entries.mjs'],
    ['for (const m of "a".matchAll(/a/g)) {}', 'probe-match-all.mjs'],
    ['const x = [1].flatMap((v) => [v]);', 'probe-flat-map.mjs'],
    ['Promise.allSettled([]);', 'probe-all-settled.mjs'],
  ];
  for (const [code, label] of probes) {
    const violations = scanSourceText(code, label);
    assert.ok(
      violations.some((v) => v.rule === RULE && v.severity === 'error'),
      `${label}: scanner must flag ${RULE}`,
    );
  }
});
