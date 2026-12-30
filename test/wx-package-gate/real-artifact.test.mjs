import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyFileKind,
  estimateGzipBytesForFiles,
  evaluateWxPackageSizes,
  inspectWxPackageDir,
} from '../../tools/wx-package-gate/package-gate.mjs';

const MiB = 1024 * 1024;

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

test('M117 source maps classify as source-map, counted in bytes but excluded from JS totals', () => {
  assert.equal(classifyFileKind('game.js.map'), 'source-map');
  assert.equal(classifyFileKind('bundle.mjs.map'), 'source-map');
  assert.equal(classifyFileKind('styles.css.map'), 'source-map');
  assert.equal(classifyFileKind('game.js'), 'js');
  assert.equal(classifyFileKind('icon.png'), 'image');
  assert.equal(classifyFileKind('layout_kernel.wasm'), 'wasm');
  assert.equal(classifyFileKind('fonts/ui.ttf'), 'font');

  withTempDir('m117-sourcemap-', (dir) => {
    fs.writeFileSync(path.join(dir, 'game.js'), Buffer.alloc(1000, 0x61));
    fs.writeFileSync(path.join(dir, 'game.js.map'), Buffer.alloc(5000, 0x62));
    const r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.actual.mainBytes, 6000, 'source map bytes still counted in package total');
    assert.equal(r.breakdown.js.fileCount, 1, 'source map must not inflate JS file count');
    assert.equal(r.breakdown.js.totalBytes, 1000);
    assert.equal(r.breakdown.sourceMaps.fileCount, 1);
    assert.equal(r.breakdown.sourceMaps.totalBytes, 5000);
    assert.equal(r.breakdown.kindSummary.find((k) => k.kind === 'source-map').bytes, 5000);
    assert.ok(r.breakdown.webArtifactObservations.some((o) => o.code === 'SOURCE_MAPS_COUNTED_IN_PACKAGE_BYTES'));
  });
});

test('M117 Web artifact without WX manifest surfaces WEB_ARTIFACT_NO_WX_MANIFEST observation', () => {
  withTempDir('m117-web-nomanifest-', (dir) => {
    fs.writeFileSync(path.join(dir, 'game.html'), '<!doctype html><title>game</title>');
    fs.writeFileSync(path.join(dir, 'game.js'), Buffer.alloc(2048, 0x61));
    const inspection = inspectWxPackageDir(dir);
    assert.equal(inspection.manifest, null);
    assert.ok(inspection.webArtifactObservations.some((o) => o.code === 'WEB_ARTIFACT_NO_WX_MANIFEST'));
    // No manifest => all files attributed to main (documented trial semantics)
    assert.equal(inspection.stats.subpackages.length, 0);
    const r = evaluateWxPackageSizes(inspection);
    assert.equal(r.actual.mainBytes, inspection.stats.totalBytes);
    assert.ok(r.breakdown.webArtifactObservations.length >= 1);
    assert.match(r.breakdown.webArtifactObservations[0].message, /not a real WX packaging result/);

    // With a manifest declaring subpackages, the Web observation disappears
    fs.writeFileSync(path.join(dir, 'game.json'), JSON.stringify({ subpackages: [{ root: 'sub' }] }));
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'a.js'), Buffer.alloc(100, 0x62));
    const withManifest = inspectWxPackageDir(dir);
    assert.equal(withManifest.webArtifactObservations.some((o) => o.code === 'WEB_ARTIFACT_NO_WX_MANIFEST'), false);
  });
});

test('M117 gzip estimate is informational, deterministic, and never changes pass/fail', () => {
  const files = [
    { path: 'a.js', bytes: 10000, readBytes: () => Buffer.alloc(10000, 0x61) },
    { path: 'b.png', bytes: 10000, readBytes: () => Buffer.alloc(10000, 0x00) },
  ];
  const gz = estimateGzipBytesForFiles(files);
  assert.equal(gz.performed, true);
  assert.ok(gz.totalGzipBytes > 0 && gz.totalGzipBytes < 20000, `expected compression win, got ${gz.totalGzipBytes}`);
  // Determinism: mtime=0 => identical across runs
  assert.equal(estimateGzipBytesForFiles(files).totalGzipBytes, gz.totalGzipBytes);
  // Pure {path,bytes} list without readable bytes => not performed, null total
  const lazy = estimateGzipBytesForFiles([{ path: 'x.js', bytes: 123 }]);
  assert.equal(lazy.performed, false);
  assert.equal(lazy.totalGzipBytes, null);

  withTempDir('m117-gzip-', (dir) => {
    fs.writeFileSync(path.join(dir, 'game.js'), Buffer.alloc(4 * MiB + 1, 0x00));
    const r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    // Uncompressed bytes judge the gate: 4MiB+1 of zeros must FAIL even though gzip is tiny
    assert.equal(r.pass, false);
    assert.equal(r.failures[0].code, 'MAIN_PACKAGE_OVER_LIMIT');
    assert.equal(r.breakdown.gzipEstimate.performed, true);
    assert.ok(r.breakdown.gzipEstimate.totalGzipBytes < 100 * 1024);
  });
});

test('M117 wasm counts toward its owning package (main) and classifies as wasm kind', () => {
  withTempDir('m117-wasm-', (dir) => {
    fs.mkdirSync(path.join(dir, 'audit-wasm'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'audit-wasm', 'audit_core.wasm'), Buffer.alloc(733959, 0x01));
    fs.writeFileSync(path.join(dir, 'game.js'), Buffer.alloc(100, 0x61));
    const r = evaluateWxPackageSizes(inspectWxPackageDir(dir));
    assert.equal(r.actual.mainBytes, 733959 + 100);
    assert.equal(r.breakdown.kindSummary.find((k) => k.kind === 'wasm').bytes, 733959);
    assert.equal(r.breakdown.topFiles[0].path, 'audit-wasm/audit_core.wasm');
  });
});
