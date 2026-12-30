// M473: residual ES2018 wx source hygiene for the six runtime modules left
// out of M467 (globalThis timers / clock / ctor lookups and Object.fromEntries).
// Verifies the wx source scan (tools/wx-ir-audit/check-wx-sources.mjs) reports
// zero no-es2019-builtins violations on each swept file and that the
// replacements stay LF-only code. Evidence layer: static-source-scan only
// (no wx runtime / L3 / L4 claims).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RULE_INFO,
  checkWxSources,
  scanSourceText,
} from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const RULE = 'no-es2019-builtins';

const SWEPT_FILES = [
  'src/air-web-boot/resources.mjs',
  'src/air-web-boot/images.mjs',
  'src/air-webhost/host.mjs',
  'src/air-vnode/query-core-adapter.mjs',
  'src/air-kernel-core/br-loader.mjs',
  'src/perf-gate/latency-stats.mjs',
];

test('M473 swept src modules are clean under the wx source scan (zero no-es2019-builtins violations)', () => {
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
  }
});

test('M473 scanner positive controls still flag globalThis and Object.fromEntries', () => {
  const probes = [
    ['const g = globalThis;', 'probe-global.mjs'],
    ['const o = Object.fromEntries([]);', 'probe-from-entries.mjs'],
  ];
  for (const [code, label] of probes) {
    const violations = scanSourceText(code, label);
    assert.ok(
      violations.some((v) => v.rule === RULE && v.severity === 'error'),
      `${label}: scanner must flag ${RULE}`,
    );
  }
});
