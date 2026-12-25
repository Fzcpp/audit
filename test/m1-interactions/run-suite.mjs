// Pure-Node runner for the M1 public-interaction suite.
// Usage: node test/m1-interactions/run-suite.mjs [--json <path>]
// Prints per-case verdicts plus the 100% pass-rate summary. Exits non-zero
// unless every case passes and every negative control holds. Never writes
// under reports/; --json must point outside reports/ (or is refused).

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { runAllCases } from './cases.mjs';

function parseArgs(argv) {
  const out = { json: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--json') {
      out.json = argv[i + 1] || null;
      i += 1;
    } else if (argv[i].startsWith('--json=')) {
      out.json = argv[i].slice('--json='.length);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const report = runAllCases();

for (const r of report.results) {
  const neg = r.negative && r.negative.ok ? 'neg-ok' : 'NEG-FAIL';
  console.log(`${r.status.toUpperCase()} ${r.category}/${r.id} [${neg}]`);
  if (r.status !== 'pass') console.log(`  error: ${r.detail && r.detail.error}`);
}

console.log(
  `M1 public interactions: ${report.passed}/${report.total} passed `
  + `(${Math.round(report.passRate * 100)}%), negatives ${report.negativesOk}/${report.total}`,
);

if (args.json) {
  const target = path.resolve(args.json);
  if (target.includes(`${path.sep}reports${path.sep}`)) {
    console.error(`refusing to write under reports/: ${target}`);
    process.exit(2);
  }
  writeFileSync(target, `${JSON.stringify({
    suite: 'm1-public-interactions',
    total: report.total,
    passed: report.passed,
    failed: report.failed,
    passRate: report.passRate,
    negativesOk: report.negativesOk,
    results: report.results.map((r) => ({
      id: r.id, category: r.category, status: r.status, detail: r.detail, negative: r.negative,
    })),
  }, null, 2)}\n`, 'utf8');
  console.log(`wrote ${target}`);
}

if (report.failed > 0 || report.passRate !== 1 || report.negativesOk !== report.total) {
  process.exit(1);
}
