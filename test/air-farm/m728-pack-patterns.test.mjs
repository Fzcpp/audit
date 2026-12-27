// M728: air-farm queue gaps — (1) the default pack include must ship the committed
// wasm under crates/ so wasm-reading suites run on the remote instead of failing
// with missing-file errors; (2) `**` as a whole glob segment must match zero
// segments (`test/**/x.test.mjs` matches `test/x.test.mjs`, `**/*.test.mjs`
// matches a top-level file) while a trailing `a/**` still requires the separator.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_INCLUDE,
  collectPackFiles,
  matchesPattern,
  filterFilesByPatterns,
} from '../../tools/air-farm/pack.mjs';

const withTempDir = async (fn) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'air-farm-m728-'));
  try {
    return await fn(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

test('m728 pack: DEFAULT_INCLUDE ships crates/ so committed wasm reaches the remote', () => {
  assert.deepEqual(DEFAULT_INCLUDE, ['src', 'tools', 'test', 'crates', 'package.json']);
  return withTempDir((tmp) => {
    mkdirSync(path.join(tmp, 'crates', 'audit-font-shaper', 'dist'), { recursive: true });
    mkdirSync(path.join(tmp, 'crates', 'audit-layout-kernel', 'dist'), { recursive: true });
    mkdirSync(path.join(tmp, 'crates', 'audit-layout-kernel', 'target', 'release'), { recursive: true });
    mkdirSync(path.join(tmp, 'src'), { recursive: true });
    writeFileSync(path.join(tmp, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'), 'WASM');
    writeFileSync(path.join(tmp, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm'), 'WASM');
    writeFileSync(path.join(tmp, 'crates', 'audit-layout-kernel', 'target', 'release', 'build.wasm'), 'WASM');
    writeFileSync(path.join(tmp, 'crates', 'audit-font-shaper', 'Cargo.toml'), '[package]\n');
    writeFileSync(path.join(tmp, 'src', 'ok.mjs'), 'export const x = 1;\n');
    const files = collectPackFiles(tmp, DEFAULT_INCLUDE);
    assert.ok(files.includes('crates/audit-font-shaper/dist/audit_font_shaper.wasm'), `missing shaper wasm in ${files.join(',')}`);
    assert.ok(files.includes('crates/audit-layout-kernel/dist/audit_layout_kernel.wasm'));
    assert.ok(!files.some((f) => f.includes('/target/')), 'cargo target output must stay out of the pack');
  });
});

test('m728 patterns: ** segment matches zero or more path segments', () => {
  const cases = [
    ['test/foo.test.mjs', 'test/**/foo.test.mjs', true],
    ['test/a/foo.test.mjs', 'test/**/foo.test.mjs', true],
    ['test/a/b/foo.test.mjs', 'test/**/foo.test.mjs', true],
    ['test/a/bar.test.mjs', 'test/**/foo.test.mjs', false],
    ['x.test.mjs', '**/*.test.mjs', true],
    ['test/x.test.mjs', '**/*.test.mjs', true],
    ['a/b/c.test.mjs', '**/*.test.mjs', true],
    ['x.mjs', '**/*.test.mjs', false],
    ['a/b/c', 'a/**/c', true],
    ['a/x/b/c', 'a/**/b/c', true],
    ['a/x/y/c', 'a/**/b/c', false],
  ];
  for (const [file, pattern, expected] of cases) {
    assert.equal(matchesPattern(file, pattern), expected, `${pattern} vs ${file}`);
  }
  // Trailing `a/**` still requires the separator: `a` alone must not match.
  assert.equal(matchesPattern('a/b', 'a/**'), true);
  assert.equal(matchesPattern('a/b/c', 'a/**'), true);
  assert.equal(matchesPattern('a', 'a/**'), false);
  // In-segment `**` keeps spanning separators (previous behaviour preserved).
  assert.equal(matchesPattern('axb', 'a**b'), true);
  assert.equal(matchesPattern('a/x/b', 'a**b'), true);
  // Single `*` still refuses to cross segments.
  assert.equal(matchesPattern('test/a.test.mjs', 'test/*.test.mjs'), true);
  assert.equal(matchesPattern('test/a/b.test.mjs', 'test/*.test.mjs'), false);
  // filterFilesByPatterns end-to-end (the --pattern queue path).
  assert.deepEqual(
    filterFilesByPatterns(
      ['test/top.test.mjs', 'test/a/x.test.mjs', 'test/b/y.test.mjs'],
      'test/**/x.test.mjs',
    ),
    ['test/a/x.test.mjs'],
  );
  assert.deepEqual(
    filterFilesByPatterns(['test/top.test.mjs', 'test/a/x.test.mjs'], '**/*.test.mjs'),
    ['test/top.test.mjs', 'test/a/x.test.mjs'],
  );
});
