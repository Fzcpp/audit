import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  evaluateIndependentReferences,
  evaluateWxPackageSizes,
  inspectWxPackageDir,
} from '../../tools/wx-package-gate/package-gate.mjs';
import { parseCheckWxPackageArgs } from '../../tools/wx-package-gate/check-wx-package.mjs';
import { crc32, parseZipArchive } from '../../tools/wx-package-gate/zip-reader.mjs';

const MiB = 1024 * 1024;
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'wx-package-gate', 'check-wx-package.mjs');
const MATRIX_PATH = path.join(AUDIT_DIR, 'tools', 'wx-package-gate', 'run-matrix.mjs');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

function buildStoredZip(entries, comment = '') {
  const chunks = []; const central = []; let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    chunks.push(lh, name, data);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE((3 << 8) | 20, 4); cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + data.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocdOffset = offset + cdBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
  const commentBuf = Buffer.from(comment, 'utf8');
  eocd.writeUInt16LE(commentBuf.length, 20);
  return { buf: Buffer.concat([...chunks, cdBuf, eocd, commentBuf]), cdBuf, cdOffset: offset, eocdOffset };
}

test('M185-F1 template-literal dynamic import/require of ../shared.js fails independent self-containment scan', () => {
  const subs = [{ root: 'indie', rootPrefix: 'indie/', name: 'indie', independent: true }];
  const files = [
    { path: 'shared.js', bytes: 10, ownerType: 'main' },
    { path: 'indie/main.js', bytes: 50, ownerType: 'independent-subpackage', readText: () => 'const s = await import(`../shared.js`);\n' },
    { path: 'indie/other.js', bytes: 50, ownerType: 'independent-subpackage', readText: () => 'const t = require(`../shared.js`);\n' },
    { path: 'indie/local.js', bytes: 50, ownerType: 'independent-subpackage', readText: () => 'const u = await import(`./local2.js`);\n' },
    { path: 'indie/local2.js', bytes: 10, ownerType: 'independent-subpackage' },
  ];
  const r = evaluateIndependentReferences(files, subs);
  assert.equal(r.performed, true);
  const filesHit = new Set(r.violations.map((v) => v.file));
  assert.ok(filesHit.has('indie/main.js'), `template import must be flagged: ${JSON.stringify(r.violations)}`);
  assert.ok(filesHit.has('indie/other.js'), `template require must be flagged: ${JSON.stringify(r.violations)}`);
  assert.ok(!filesHit.has('indie/local.js'), 'same-subpackage template reference must not be flagged');
});

test('M185-F2 inspectWxPackageDir honors an object manifest instead of silently ignoring it', () => {
  withTempDir('m185-dir-obj-manifest-', (dir) => {
    fs.writeFileSync(path.join(dir, 'game.js'), Buffer.alloc(100, 0x61));
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'a.js'), Buffer.alloc(200, 0x62));
    const insp = inspectWxPackageDir(dir, { manifest: { subpackages: [{ root: 'sub' }] } });
    assert.equal(insp.stats.subpackages.length, 1);
    assert.equal(insp.stats.subpackages[0].bytes, 200);
    assert.equal(insp.stats.mainBytes, 100);
    const result = evaluateWxPackageSizes(insp);
    assert.equal(result.pass, true);
    // invalid object manifest must be rejected, not ignored
    assert.throws(
      () => inspectWxPackageDir(dir, { manifest: { subpackages: [{ root: '../escape' }] } }),
      /路径穿越|INVALID/,
    );
  });
});

test('M185-F3 EOCD signature embedded in archive comment cannot hijack central directory to hide a 5 MiB file', () => {
  const big = Buffer.alloc(5 * MiB, 0x41);
  const real = buildStoredZip([{ name: 'a.js', data: 'hello' }, { name: 'big.js', data: big }]);
  const fakeCD = real.cdBuf.subarray(0, 46 + Buffer.byteLength('a.js'));
  const commentStart = real.eocdOffset + 22;
  const fake = Buffer.alloc(22);
  fake.writeUInt32LE(0x06054b50, 0); fake.writeUInt16LE(1, 8); fake.writeUInt16LE(1, 10);
  fake.writeUInt32LE(fakeCD.length, 12); fake.writeUInt32LE(commentStart, 16); fake.writeUInt16LE(0, 20);
  const comment = Buffer.concat([Buffer.from(fakeCD), fake]);
  const head = Buffer.from(real.buf.subarray(0, real.eocdOffset + 22));
  head.writeUInt16LE(comment.length, real.eocdOffset + 20);
  // The real EOCD's commentLength (offset +20) must cover the whole comment
  // (incl. the forged bytes) for the real EOCD to be a candidate at all; the
  // forged EOCD inside the comment then becomes a second valid candidate.
  const hijacked = Buffer.concat([head, comment]);
  let parsed = null;
  try { parsed = parseZipArchive(hijacked); } catch { parsed = null; }
  if (parsed) {
    const total = parsed.files.reduce((s, f) => s + f.uncompressedSize, 0);
    assert.equal(total, 5 * MiB + 5, `comment EOCD hijacked the directory: total=${total} files=${parsed.files.map((f) => f.path).join(',')}`);
  }
  // control: same archive without the spoofed comment parses fully
  const clean = parseZipArchive(real.buf);
  assert.equal(clean.files.reduce((s, f) => s + f.uncompressedSize, 0), 5 * MiB + 5);
});

test('M185-F4 CLI invoked through a junction path still runs and prints usage', () => {
  withTempDir('m185-junction-', (dir) => {
    const toolDir = path.join(AUDIT_DIR, 'tools', 'wx-package-gate');
    const junction = path.join(dir, 'gate');
    fs.symlinkSync(toolDir, junction, 'junction');
    const res = spawnSync(process.execPath, [path.join(junction, 'check-wx-package.mjs'), '--help'], {
      encoding: 'utf8', timeout: 30000,
    });
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${(res.stderr || '').slice(0, 300)}`);
    assert.match(res.stdout || '', /Usage:/);
  });
});

test('M185-F5 run-matrix --out redirects reports and unknown args exit 2', () => {
  withTempDir('m185-matrix-out-', (dir) => {
    const outDir = path.join(dir, 'out');
    const res = spawnSync(process.execPath, [MATRIX_PATH, '--out', outDir], {
      cwd: AUDIT_DIR, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, AUDIT_GAMES_ROOT: path.join(dir, 'no-such-games') },
    });
    assert.equal(res.status, 0, `status=${res.status}\n${res.stdout}\n${res.stderr}`);
    assert.ok(fs.existsSync(path.join(outDir, 'wx-package-matrix.json')), `--out report missing:\n${res.stdout}\n${res.stderr}`);
    assert.ok(fs.existsSync(path.join(outDir, 'WX-PACKAGE-MATRIX-REPORT.md')), `--out markdown missing:\n${res.stdout}\n${res.stderr}`);
    const bad = spawnSync(process.execPath, [MATRIX_PATH, '--bogus-flag'], {
      cwd: AUDIT_DIR, encoding: 'utf8', timeout: 60000,
    });
    assert.equal(bad.status, 2, `unknown matrix arg must exit 2, got ${bad.status}`);
  });
});

test('M185-F6 duplicate CLI flags are rejected instead of silently last-wins', () => {
  assert.throws(() => parseCheckWxPackageArgs(['--dir', 'a', '--dir', 'b']), /重复/);
  assert.throws(() => parseCheckWxPackageArgs(['--zip', 'a.zip', '--zip=b.zip']), /重复/);
  assert.throws(() => parseCheckWxPackageArgs(['--json', 'a.json', '--json', 'b.json']), /重复/);
  assert.throws(() => parseCheckWxPackageArgs(['--manifest', 'a.json', '--manifest', 'b.json']), /重复/);
  // single flags still parse, including = form
  const ok = parseCheckWxPackageArgs(['--dir=some/dir', '--json', 'out.json']);
  assert.equal(ok.dir, 'some/dir');
  assert.equal(ok.json, 'out.json');
});
