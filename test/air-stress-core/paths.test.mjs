import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageConfigError, WORKTREE_ROOT, assertOutDirAllowed } from '../../tools/air-stress-core/paths.mjs';
import { normalizeStressOptions, parseStressArgs, assertScenarioIds, formatHelp, resolveChromeForRun, runStress } from '../../tools/air-stress-core/run-stress.mjs';
import { resolveStressUrlPath } from '../../tools/air-stress-core/http-server.mjs';
import { computeNonBlankRatio, parseCssRgb } from '../../tools/air-stress-core/png-nonblank.mjs';
import { encodePng } from '../../tools/air-gate/png-diff.mjs';

test('路径守卫：out 指向 reports / Reports / REPORTS / a/../reports 全部拒绝', () => {
  const bad = [
    path.join(WORKTREE_ROOT, 'reports'),
    path.join(WORKTREE_ROOT, 'reports', 'stress'),
    path.join(WORKTREE_ROOT, 'Reports'),
    path.join(WORKTREE_ROOT, 'Reports', 'Stress'),
    path.join(WORKTREE_ROOT, 'REPORTS', 'Stress'),
    path.join(WORKTREE_ROOT, 'a', '..', 'reports'),
    path.join(WORKTREE_ROOT, 'a', '..', 'Reports', 'sub'),
    path.join(os.tmpdir(), 'Reports', 'stress-m825'),
    path.join(os.tmpdir(), 'REPORTS'),
    'reports',
    'Reports/foo',
    'REPORTS',
    '',
    '   ',
  ];
  for (const p of bad) {
    assert.throws(() => assertOutDirAllowed(p, { repoRoots: [WORKTREE_ROOT] }), UsageConfigError, `expected rejection for ${p}`);
  }
  assert.throws(() => normalizeStressOptions({ scenarios: 's1-dense-cards' }), UsageConfigError);
  assert.throws(() => assertOutDirAllowed(path.join(WORKTREE_ROOT, 'other-subdir'), { repoRoots: [WORKTREE_ROOT] }), UsageConfigError);
});

test('路径守卫正向：worktree out/ 与系统 tmpdir 允许', () => {
  const g1 = assertOutDirAllowed(path.join(WORKTREE_ROOT, 'out', 'stress-core-selftest'), { repoRoots: [WORKTREE_ROOT] });
  assert.equal(g1.allowedRoot, 'repo-out');
  const g2 = assertOutDirAllowed(path.join(os.tmpdir(), 'm825-out-test'), { repoRoots: [WORKTREE_ROOT] });
  assert.equal(g2.allowedRoot, 'tmpdir');
  const opts = normalizeStressOptions({ out: path.join(WORKTREE_ROOT, 'out', 'stress-cli-check'), scenarios: 's1-dense-cards,s4-text-ticker', durationMs: '3000', order: 'abba' });
  assert.equal(opts.durationMs, 3000);
  assert.deepEqual(opts.scenarios, ['s1-dense-cards', 's4-text-ticker']);
  // Pure option normalization must stay cross-platform / zero-disk-dependency:
  // it never resolves Chrome (so it passes on Linux hosts without Chrome, where
  // CHROME is unset or points elsewhere), and a missing --chrome stays null.
  assert.equal(opts.chromePath, null);
  const prevChromeEnv = process.env.CHROME;
  try {
    process.env.CHROME = '/nonexistent/chrome-for-purity-check';
    const pure = normalizeStressOptions({ out: path.join(os.tmpdir(), 'm825-pure-opts'), scenarios: 's1-dense-cards', durationMs: '3000', order: 'abba', chromePath: '/nonexistent/chrome' });
    assert.equal(pure.chromePath, '/nonexistent/chrome', 'normalizeStressOptions keeps chromePath verbatim without validating');
  } finally {
    if (prevChromeEnv === undefined) delete process.env.CHROME; else process.env.CHROME = prevChromeEnv;
  }
});

test('Chrome 校验在真正启动浏览器入口懒校验：坏 chromePath 被拒绝（不删坏参数覆盖）', async () => {
  // Lazy validation helper rejects a non-existent binary...
  assert.throws(() => resolveChromeForRun('/nonexistent/chrome-m825'), UsageConfigError);
  // ...and runStress rejects before creating any browser/out artifacts.
  await assert.rejects(
    () => runStress({ out: path.join(os.tmpdir(), 'm825-bad-chrome-run'), scenarios: 's1-dense-cards', chromePath: '/nonexistent/chrome-m825' }),
    UsageConfigError,
  );
  // An existing executable (process.execPath) passes the lazy check.
  assert.equal(resolveChromeForRun(process.execPath), path.resolve(process.execPath));
});

test('CLI 解析：--uncapped、缺失/未知参数处理与路径守卫 exit 语义', () => {
  const raw = parseStressArgs(['--out', 'out/x', '--scenarios', 's1-dense-cards', '--duration-ms', '3000', '--uncapped']);
  assert.equal(raw.uncapped, true);
  assert.equal(raw.outDir, 'out/x');
  assert.throws(() => parseStressArgs(['--bogus']), UsageConfigError);
  assert.throws(() => normalizeStressOptions({ out: 'reports/stress' }), UsageConfigError);
  assert.throws(() => normalizeStressOptions({ out: 'Reports/stress' }), UsageConfigError);
  assert.throws(() => normalizeStressOptions({ out: 'REPORTS' }), UsageConfigError);
  assert.throws(() => normalizeStressOptions({ out: 'a/../reports' }), UsageConfigError);
  assert.throws(() => assertScenarioIds('not-a-fixture'), UsageConfigError);
  assert.ok(formatHelp().includes('--out'));
});

test('HTTP 路由映射：/orig/、/audit/、/audit/__engine/、/__engine/ 全部映射且防 .. 穿越', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm825-http-map-'));
  try {
    const fixturesRoot = path.join(tmp, 'fixtures');
    const adapterBuildRoot = path.join(tmp, 'adapter-build');
    fs.mkdirSync(path.join(fixturesRoot, 's1'), { recursive: true });
    fs.writeFileSync(path.join(fixturesRoot, 's1', 'index.html'), 'ORIG_HTML');
    fs.mkdirSync(path.join(adapterBuildRoot, 's1', 'game'), { recursive: true });
    fs.writeFileSync(path.join(adapterBuildRoot, 's1', 'index.html'), 'AUDIT_HOST_HTML');
    fs.writeFileSync(path.join(adapterBuildRoot, 's1', 'rules.apr1'), Buffer.from([1, 2, 3]));
    fs.mkdirSync(path.join(adapterBuildRoot, '__engine'), { recursive: true });
    fs.writeFileSync(path.join(adapterBuildRoot, '__engine', 'air-adapter.bundle.mjs'), 'export const x=1;');

    const m1 = resolveStressUrlPath('/orig/s1/index.html', { fixturesRoot, adapterBuildRoot });
    assert.equal(m1.ok, true);
    assert.equal(fs.readFileSync(m1.filePath, 'utf8'), 'ORIG_HTML');

    const m2 = resolveStressUrlPath('/audit/s1/index.html', { fixturesRoot, adapterBuildRoot });
    assert.equal(m2.ok, true);
    assert.equal(fs.readFileSync(m2.filePath, 'utf8'), 'AUDIT_HOST_HTML');

    const m3 = resolveStressUrlPath('/audit/__engine/air-adapter.bundle.mjs', { fixturesRoot, adapterBuildRoot });
    assert.equal(m3.ok, true, 'mission-critical /audit/__engine/ mapping must resolve 200');
    assert.equal(m3.contentType, 'text/javascript; charset=utf-8');

    const m4 = resolveStressUrlPath('/__engine/air-adapter.bundle.mjs', { fixturesRoot, adapterBuildRoot });
    assert.equal(m4.ok, true);

    assert.equal(resolveStressUrlPath('/orig/../secrets.txt', { fixturesRoot, adapterBuildRoot }).ok, false);
    assert.equal(resolveStressUrlPath('/audit/%2e%2e/secrets.txt', { fixturesRoot, adapterBuildRoot }).ok, false);
    assert.equal(resolveStressUrlPath('/audit/missing/file.mjs', { fixturesRoot, adapterBuildRoot }).status, 404);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('PNG nonBlankRatio：纯色背景为 0，非背景像素被统计', () => {
  assert.deepEqual(parseCssRgb('rgb(13, 18, 28)'), { r: 13, g: 18, b: 28 });
  assert.deepEqual(parseCssRgb('#0d121c'), { r: 13, g: 18, b: 28 });
  const blank = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < 16 * 16; i++) {
    blank[i * 4] = 13; blank[i * 4 + 1] = 18; blank[i * 4 + 2] = 28; blank[i * 4 + 3] = 255;
  }
  const pngBlank = encodePng({ width: 16, height: 16, data: blank });
  assert.equal(computeNonBlankRatio(pngBlank, { r: 13, g: 18, b: 28 }).nonBlankRatio, 0);

  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 16; x++) {
      const idx = (y * 16 + x) * 4;
      blank[idx] = 250; blank[idx + 1] = 250; blank[idx + 2] = 250;
    }
  }
  const pngHalf = encodePng({ width: 16, height: 16, data: blank });
  assert.ok(Math.abs(computeNonBlankRatio(pngHalf, { r: 13, g: 18, b: 28 }).nonBlankRatio - 0.5) < 0.01);
});
