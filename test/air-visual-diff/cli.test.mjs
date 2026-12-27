import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { encodePng } from '../../tools/air-gate/png-diff.mjs';
import { makeOriginalTiny, makeAirTiny, decodePng } from './fixtures.mjs';

const COMPARE_SCRIPT = fileURLToPath(new URL('../../tools/air-visual-diff/compare.mjs', import.meta.url));

function runCompareCli(args) {
  const res = spawnSync(process.execPath, [COMPARE_SCRIPT, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error || null,
  };
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

test('cli: usage/config refusals exit 2 with nothing written (mask, numerics, reports/, unknown flag)', async () => {
  await withTempDir('air-visual-diff-cli-', async (tmpDir) => {
    const outDir = path.join(tmpDir, 'out', 'cli');
    const cases = [
      { args: ['--mask', '[bad', '--out-dir', outDir], stderr: /mask/ },
      { args: ['--width', '-50', '--out-dir', outDir], stderr: /width must be a positive integer/ },
      { args: ['--height', '0', '--out-dir', outDir], stderr: /height must be a positive integer/ },
      { args: ['--tile-size', '0', '--out-dir', outDir], stderr: /tileSize must be a positive integer/ },
      { args: ['--dpr', '-1', '--out-dir', outDir], stderr: /dpr must be a finite number/ },
      { args: ['--top-regions', '-1', '--out-dir', outDir], stderr: /topRegions must be a non-negative integer/ },
      { args: ['--out-dir', path.join(tmpDir, 'reports', 'cli')], stderr: /reports/ },
      { args: ['--bogus'], stderr: /unknown argument/ },
    ];
    for (const c of cases) {
      const res = runCompareCli(c.args);
      assert.equal(res.status, 2, `args ${JSON.stringify(c.args)} -> status ${res.status}, stderr=${res.stderr}`);
      assert.match(res.stderr, c.stderr);
    }
    assert.equal(fs.existsSync(path.join(outDir, 'report.json')), false);
    assert.equal(fs.existsSync(path.join(tmpDir, 'reports', 'cli', 'report.json')), false);
  });
});

test('cli: offline compare exits 0, reports actual viewport, and exit 1 on diff failure', async () => {
  await withTempDir('air-visual-diff-cli-', async (tmpDir) => {
    const fixturesDir = path.join(tmpDir, 'fixtures');
    fs.mkdirSync(fixturesDir, { recursive: true });
    const originalPath = path.join(fixturesDir, 'original.png');
    const airPath = path.join(fixturesDir, 'air.png');
    fs.writeFileSync(originalPath, encodePng(makeOriginalTiny()));
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const outDir = path.join(tmpDir, 'out', 'cli');
    const ok = runCompareCli(['--original', originalPath, '--air', airPath, '--out-dir', outDir]);
    assert.equal(ok.status, 0, ok.stderr);
    const summary = JSON.parse(ok.stdout);
    assert.equal(summary.pass, true);
    assert.deepEqual(summary.viewport, { width: 8, height: 8, dpr: null });
    assert.equal(summary.requestedViewport, null);
    assert.deepEqual(summary.requestedViewport, null);
    const written = JSON.parse(fs.readFileSync(path.join(outDir, 'report.json'), 'utf8'));
    assert.equal(written.schema, 'air-visual-diff/1');
    assert.deepEqual(written.viewport, { width: 8, height: 8, dpr: null });
    assert.equal(written.summary.diffPixels, 1);

    // Size-mismatched inputs fail closed in the diff stage -> exit 1.
    const airBadPath = path.join(fixturesDir, 'air-small.png');
    fs.writeFileSync(airBadPath, encodePng({ width: 4, height: 4, data: new Uint8ClampedArray(4 * 4 * 4).fill(0) }));
    const failOutDir = path.join(tmpDir, 'out', 'cli-fail');
    const fail = runCompareCli(['--original', originalPath, '--air', airBadPath, '--out-dir', failOutDir]);
    assert.equal(fail.status, 1, fail.stderr);
    const failReport = JSON.parse(fs.readFileSync(path.join(failOutDir, 'report.json'), 'utf8'));
    assert.equal(failReport.pass, false);
    assert.ok(failReport.reasons.some((r) => r.includes('visual diff failed')));
  });
});

test('cli: input alias refusal exits 2 and leaves the input bytes intact', async () => {
  await withTempDir('air-visual-diff-cli-', async (tmpDir) => {
    const outRoot = path.join(tmpDir, 'out');
    fs.mkdirSync(outRoot, { recursive: true });
    const originalPath = path.join(outRoot, 'orig.png');
    const airPath = path.join(outRoot, 'air.png');
    const originalBytes = encodePng(makeOriginalTiny());
    fs.writeFileSync(originalPath, originalBytes);
    fs.writeFileSync(airPath, encodePng(makeAirTiny()));
    const res = runCompareCli(['--original', originalPath, '--air', airPath, '--report', originalPath]);
    assert.equal(res.status, 2, res.stderr);
    assert.match(res.stderr, /refusing to overwrite/);
    assert.equal(fs.readFileSync(originalPath).equals(originalBytes), true);
    // The original still decodes as a PNG (never overwritten by report JSON).
    assert.equal(decodePng(fs.readFileSync(originalPath)).width, 8);
  });
});
