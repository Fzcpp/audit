import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  EXIT_CLEAN,
  EXIT_USAGE_ERROR,
  isSameFileIdentity,
  runCli,
} from '../../tools/wx-ir-audit/check-wx-sources.mjs';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-ir-m244-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function captureRunCli(argv, cwd) {
  let stdout = '';
  let stderr = '';
  const status = runCli(argv, {
    cwd,
    stdout: { write(chunk) { stdout += chunk; } },
    stderr: { write(chunk) { stderr += chunk; } },
  });
  return { status, stdout, stderr };
}

function legacyStatFromBigIntStat(realStat, inoNumber) {
  return {
    dev: Number(realStat.dev),
    ino: inoNumber,
    isDirectory: () => realStat.isDirectory(),
    isFile: () => realStat.isFile(),
  };
}

test('file identity comparison requires exact bigint dev/ino and never collapses distinct 64-bit inos (M244)', () => {
  const low = 13229323909306111n;
  const high = 13229323909306113n;
  assert.equal(Number(low), Number(high), 'premise: Windows 64-bit inos beyond 2^53 collide when rounded to Number');

  assert.equal(isSameFileIdentity({ dev: 1n, ino: low }, { dev: 1n, ino: high }), false);
  assert.equal(isSameFileIdentity({ dev: 1n, ino: low }, { dev: 1n, ino: low }), true);
  assert.equal(isSameFileIdentity({ dev: 1n, ino: low }, { dev: 2n, ino: low }), false);
  assert.equal(isSameFileIdentity({ dev: 1n, ino: 0n }, { dev: 1n, ino: 0n }), false);
  assert.equal(
    isSameFileIdentity({ dev: 1, ino: Number(low) }, { dev: 1, ino: Number(high) }),
    false,
    'number stats have already lost precision and must never be treated as identity matches',
  );
});

test('--out guard compares exact bigint file identity instead of precision-collapsed Number ino (M244)', () => {
  const collidingNumberIno = Number(13229323909306111n);
  assert.equal(collidingNumberIno, Number(13229323909306113n));

  withTempDir((dir) => {
    const srcDir = path.join(dir, 'src');
    const appFile = writeFile(srcDir, 'app.js', 'export const ok = 1;\n');
    const reportFile = writeFile(dir, 'report.json', '{"sentinel":"keep"}\n');

    const watched = new Set([path.resolve(appFile), path.resolve(reportFile)].map((p) => p.toLowerCase()));
    const realStatSync = fs.statSync;
    let interceptedLegacyReads = 0;
    fs.statSync = function patchedStatSync(target, options) {
      const real = realStatSync.call(fs, target, options);
      if (options && options.bigint === true) return real;
      const key = path.resolve(String(target)).toLowerCase();
      if (!watched.has(key)) return real;
      interceptedLegacyReads += 1;
      return legacyStatFromBigIntStat(real, collidingNumberIno);
    };

    try {
      const refused = captureRunCli([srcDir, '--out', reportFile], dir);
      assert.equal(refused.status, EXIT_USAGE_ERROR, `${refused.stdout}\n${refused.stderr}`);
      assert.match(refused.stderr, /refusing to overwrite existing --out file/i, `distinct files with colliding Number ino must not be reported as source aliases: ${refused.stderr}`);
      assert.doesNotMatch(refused.stderr, /same file identity/i);
      assert.equal(fs.readFileSync(reportFile, 'utf8'), '{"sentinel":"keep"}\n');

      const forced = captureRunCli([srcDir, '--out', reportFile, '--force'], dir);
      assert.equal(forced.status, EXIT_CLEAN, `${forced.stdout}\n${forced.stderr}`);
      const overwritten = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
      assert.equal(overwritten.pass, true);
      assert.equal(overwritten.staticScanOnly, true);
      assert.equal(fs.readFileSync(appFile, 'utf8'), 'export const ok = 1;\n');

      const realIdentity = realStatSync(appFile, { bigint: true });
      const reportIdentity = realStatSync(reportFile, { bigint: true });
      assert.notEqual(realIdentity.ino, reportIdentity.ino, 'fixture files must stay distinct at bigint precision');
      assert.equal(interceptedLegacyReads, 0, 'the --out guard must read identity stats with { bigint: true } only');

      const hardlink = path.join(dir, 'hardlink.json');
      let hardlinkReady = true;
      try {
        fs.linkSync(appFile, hardlink);
      } catch (err) {
        hardlinkReady = false;
        assert.ok(['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EXDEV', 'EINVAL'].includes(err.code), `unexpected linkSync error: ${err.code}`);
      }
      if (hardlinkReady) {
        const linkIdentity = realStatSync(hardlink, { bigint: true });
        assert.equal(isSameFileIdentity(linkIdentity, realIdentity), true, 'hardlink alias must keep identical exact identity');
        const forcedHardlink = captureRunCli([srcDir, '--out', hardlink, '--force'], dir);
        assert.equal(forcedHardlink.status, EXIT_USAGE_ERROR, `${forcedHardlink.stdout}\n${forcedHardlink.stderr}`);
        assert.match(forcedHardlink.stderr, /input source file/i);
        assert.equal(fs.readFileSync(appFile, 'utf8'), 'export const ok = 1;\n', '--force must never overwrite an input source through a hardlink alias');
      }
    } finally {
      fs.statSync = realStatSync;
    }
  });
});

test('--out guard still refuses a real hardlink alias when identity stats are read as bigint (M244)', () => {
  withTempDir((dir) => {
    const srcDir = path.join(dir, 'src');
    const appFile = writeFile(srcDir, 'app.js', 'export const ok = 1;\n');
    const hardlink = path.join(dir, 'alias.json');
    let hardlinkReady = true;
    try {
      fs.linkSync(appFile, hardlink);
    } catch (err) {
      hardlinkReady = false;
      assert.ok(['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EXDEV', 'EINVAL'].includes(err.code), `unexpected linkSync error: ${err.code}`);
    }
    if (!hardlinkReady) return;

    const srcIdentity = fs.statSync(appFile, { bigint: true });
    const linkIdentity = fs.statSync(hardlink, { bigint: true });
    assert.equal(isSameFileIdentity(srcIdentity, linkIdentity), true);

    const forced = captureRunCli([srcDir, '--out', hardlink, '--force'], dir);
    assert.equal(forced.status, EXIT_USAGE_ERROR, `${forced.stdout}\n${forced.stderr}`);
    assert.match(forced.stderr, /input source file/i);
    assert.equal(fs.readFileSync(appFile, 'utf8'), 'export const ok = 1;\n');

    const explicit = captureRunCli([appFile, '--out', hardlink, '--force'], dir);
    assert.equal(explicit.status, EXIT_USAGE_ERROR, `${explicit.stdout}\n${explicit.stderr}`);
    assert.match(explicit.stderr, /input source file/i);
    assert.equal(fs.readFileSync(appFile, 'utf8'), 'export const ok = 1;\n');
  });
});
