import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  validateOutDir,
  parseArgs,
  orderArms,
  UsageError,
  DEFAULT_ORDER,
  DEFAULT_WINDOW_MS,
} from '../../tools/air-game-stress/run-game-stress.mjs';

test('validateOutDir rejects reports/ case-insensitively and via .. normalisation', () => {
  for (const bad of ['reports', 'reports/', 'Reports', 'REPORTS', 'a/../reports', 'a/../Reports/x', 'x/REPORTS/y', './reports/out', 'out/../reports', 'C:/tmp/repo/Reports']) {
    assert.throws(() => validateOutDir(bad), UsageError, `must reject ${bad}`);
    try { validateOutDir(bad); } catch (err) { assert.equal(err.exitCode, 2); }
  }
  assert.throws(() => validateOutDir(''), UsageError);
  assert.throws(() => validateOutDir(null), UsageError);
  assert.throws(() => validateOutDir('   '), UsageError);
});

test('validateOutDir accepts non-reports paths and returns resolved path', () => {
  const ok = validateOutDir('out/game-stress-selftest');
  assert.equal(ok, path.resolve('out/game-stress-selftest'));
  assert.equal(validateOutDir('out/reports-not-a-dir'), path.resolve('out/reports-not-a-dir'));
  assert.equal(validateOutDir('out/my-reports/x'), path.resolve('out/my-reports/x'));
});

test('parseArgs: missing --out is UsageError exit 2; reports variants exit 2', () => {
  for (const argv of [
    ['--games', 'metro-dash'],
    ['--games', 'metro-dash', '--out', 'reports/x'],
    ['--games', 'metro-dash', '--out', 'Reports'],
    ['--games', 'metro-dash', '--out', 'a/../REPORTS'],
    ['--games', 'metro-dash', '--out', 'x/reports'],
  ]) {
    assert.throws(() => parseArgs(argv, {}), (err) => err instanceof UsageError && err.exitCode === 2, argv.join(' '));
  }
});

test('parseArgs defaults: order abba, window 10000, seed 0, buildDir under out', () => {
  const opts = parseArgs(['--games', 'metro-dash,clash-royale', '--out', 'out/x'], {});
  assert.equal(opts.order, DEFAULT_ORDER);
  assert.equal(opts.order, 'abba');
  assert.equal(opts.windowMs, DEFAULT_WINDOW_MS);
  assert.equal(opts.seed, 0);
  assert.deepEqual(opts.games, ['metro-dash', 'clash-royale']);
  assert.equal(opts.buildDir, path.resolve('out/x/adapter-build'));
  assert.equal(opts.uncapped, false);
  assert.equal(opts.skipBuild, false);
  assert.ok(Object.isFrozen(opts));
});

test('parseArgs explicit options and validation', () => {
  const opts = parseArgs([
    '--games', 'boxhead', '--seed', '42', '--window-ms', '8000', '--out', 'out/y',
    '--order', 'ab', '--uncapped', '--skip-build', '--build-dir', 'out/built',
    '--games-root', 'out/games', '--font', 'C:/f.ttc', '--font-fallback', 'C:/a.ttf',
  ], {});
  assert.equal(opts.seed, 42);
  assert.equal(opts.windowMs, 8000);
  assert.equal(opts.order, 'ab');
  assert.equal(opts.uncapped, true);
  assert.equal(opts.skipBuild, true);
  assert.equal(opts.buildDir, path.resolve('out/built'));
  assert.equal(opts.gamesRoot, path.resolve('out/games'));
  assert.equal(opts.font, 'C:/f.ttc');
  assert.deepEqual(opts.fontFallbacks, ['C:/a.ttf']);

  assert.throws(() => parseArgs(['--games', 'nope', '--out', 'out/x'], {}), UsageError);
  assert.throws(() => parseArgs(['--games', 'metro-dash', '--out', 'out/x', '--order', 'ba'], {}), UsageError);
  assert.throws(() => parseArgs(['--games', 'metro-dash', '--out', 'out/x', '--window-ms', '0'], {}), UsageError);
  assert.throws(() => parseArgs(['--games', 'metro-dash', '--out', 'out/x', '--seed', 'abc'], {}), UsageError);
  assert.throws(() => parseArgs(['--games', 'metro-dash', '--out', 'out/x', '--bogus'], {}), UsageError);
  assert.throws(() => parseArgs(['--games', 'metro-dash', '--out'], {}), UsageError);
});

test('inline --flag=value form and order expansion', () => {
  const opts = parseArgs(['--games=metro-dash', '--out=out/z', '--window-ms=3000', '--order=abba'], {});
  assert.equal(opts.windowMs, 3000);
  assert.deepEqual(orderArms('ab'), ['orig', 'audit']);
  assert.deepEqual(orderArms('abba'), ['orig', 'audit', 'audit', 'orig']);
  assert.throws(() => orderArms('xyz'), UsageError);
});

test('--help returns help flag without requiring --out', () => {
  const opts = parseArgs(['--help'], {});
  assert.equal(opts.help, true);
});
