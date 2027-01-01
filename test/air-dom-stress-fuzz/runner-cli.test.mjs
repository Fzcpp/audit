import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseFuzzArgs, UsageError } from '../../tools/air-dom-stress-fuzz/run-fuzz.mjs';
import { isForbiddenOutPath } from '../../tools/air-dom-stress-fuzz/compare.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..', '..');

test('runner CLI: missing --out is a usage refusal (exit 2)', () => {
  for (const argv of [[], ['--seeds', '1'], ['--seeds', '1', '--steps', '10']]) {
    let threw = null;
    try { parseFuzzArgs(argv); } catch (err) { threw = err; }
    assert.ok(threw instanceof UsageError, `expected UsageError for ${JSON.stringify(argv)}`);
    assert.equal(threw.exitCode, 2);
  }
});

test('runner CLI: reports output paths refused case-insensitively (exit 2)', () => {
  for (const bad of ['reports', 'Reports', 'REPORTS', 'reports/x', 'x/../reports', 'a/Reports/b/c', './REPORTS']) {
    let threw = null;
    try { parseFuzzArgs(['--seeds', '1', '--out', bad]); } catch (err) { threw = err; }
    assert.ok(threw instanceof UsageError, `expected refusal for --out ${bad}`);
    assert.equal(threw.exitCode, 2);
  }
});

test('runner CLI: valid args parse and normalise out path', () => {
  const opts = parseFuzzArgs(['--seeds', '1,2,3', '--steps', '120', '--batch', '15', '--out', 'out/dom-fuzz-shared']);
  assert.deepEqual(opts.seeds, [1, 2, 3]);
  assert.equal(opts.steps, 120);
  assert.equal(opts.batch, 15);
  assert.equal(path.isAbsolute(opts.out), true);
  assert.equal(opts.out.endsWith(path.join('out', 'dom-fuzz-shared')), true);
});

test('runner CLI: invalid numeric args fall back to usage refusal', () => {
  assert.throws(() => parseFuzzArgs(['--out', 'out/x', '--steps', '0']), UsageError);
  assert.throws(() => parseFuzzArgs(['--out', 'out/x', '--batch', '-3']), UsageError);
  assert.throws(() => parseFuzzArgs(['--out', 'out/x', '--seeds', 'abc']), UsageError);
  assert.throws(() => parseFuzzArgs(['--out', 'out/x', '--unknown-flag']), UsageError);
});

test('path guard exported from compare is shared with the runner', () => {
  assert.equal(isForbiddenOutPath('reports'), true);
  assert.equal(isForbiddenOutPath('out/dom-fuzz-shared'), false);
  assert.equal(fs.existsSync(path.join(ROOT, 'tools', 'air-dom-stress-fuzz', 'run-fuzz.mjs')), true);
});
