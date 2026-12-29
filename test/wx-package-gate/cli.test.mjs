import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

import { crc32 } from '../../tools/wx-package-gate/zip-reader.mjs';

const MiB = 1024 * 1024;
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'wx-package-gate', 'check-wx-package.mjs');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function writeSizedFile(filePath, byteLength, fill = 0x78) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'w');
  try {
    if (byteLength > 0) {
      const chunkSize = Math.min(byteLength, 1024 * 1024);
      const chunk = Buffer.alloc(chunkSize, fill);
      let written = 0;
      while (written < byteLength) {
        const n = Math.min(chunkSize, byteLength - written);
        fs.writeSync(fd, chunk, 0, n, written);
        written += n;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60000,
  });
}

function makeTinyZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    const method = e.method ?? 8;
    const comp = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    chunks.push(lh, name, comp);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + comp.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cdBuf, eocd]);
}

test('④ CLI --dir passing package exits 0 and writes complete JSON report', () => {
  withTempDir('m85-cli-pass-', (dir) => {
    const pkgDir = path.join(dir, 'pkg');
    writeJson(path.join(pkgDir, 'game.json'), {
      subpackages: [
        { root: 'games/sheep/', name: 'sheep' },
        { root: 'indie/', name: 'indie', independent: true },
      ],
    });
    writeSizedFile(path.join(pkgDir, 'game.js'), 600 * 1024);
    writeSizedFile(path.join(pkgDir, 'shared', 'runtime.js'), 300 * 1024);
    writeSizedFile(path.join(pkgDir, 'games', 'sheep', 'ui.air1'), 2 * MiB);
    writeSizedFile(path.join(pkgDir, 'indie', 'main.js'), 1024);

    const jsonOut = path.join(dir, 'out', 'report.json');
    const res = runCli(['--dir', pkgDir, '--json', jsonOut]);
    assert.equal(res.error, undefined);
    assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.match(res.stdout, /verdict=PASS/);
    assert.match(res.stderr, /PASS/);

    const json = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
    assert.equal(json.schemaVersion, 'wx-package-gate/1');
    assert.equal(json.pass, true);
    assert.equal(json.exitCode, 0);
    assert.deepEqual(json.limits, {
      mainBytes: 4194304,
      totalBytes: 31457280,
      independentSubpackageBytes: 4194304,
    });
    const manifestBytes = fs.statSync(path.join(pkgDir, 'game.json')).size;
    assert.equal(json.actual.mainBytes, 600 * 1024 + 300 * 1024 + manifestBytes);
    assert.equal(json.actual.totalBytes, 600 * 1024 + 300 * 1024 + manifestBytes + 2 * MiB + 1024);
    assert.equal(json.actual.subpackages.length, 1);
    assert.equal(json.actual.subpackages[0].root, 'games/sheep');
    assert.equal(json.actual.subpackages[0].name, 'sheep');
    assert.equal(json.actual.subpackages[0].independent, false);
    assert.equal(json.actual.subpackages[0].bytes, 2 * MiB);
    assert.equal(json.actual.subpackages[0].pass, true);
    assert.equal(json.actual.subpackages[0].overBy, 0);
    assert.equal(json.actual.independentSubpackages.length, 1);
    assert.equal(json.actual.independentSubpackages[0].independent, true);
    assert.ok(Array.isArray(json.failures) && json.failures.length === 0);
    assert.equal(json.breakdown.air1.fileCount, 1);
    assert.equal(json.breakdown.air1.files[0].path, 'games/sheep/ui.air1');
    assert.equal(json.breakdown.topFiles[0].bytes, 2 * MiB);
  });
});

test('④ CLI main package 4,194,304 exact passes and 4,194,305 exits 1 (non-zero, not warn)', () => {
  withTempDir('m85-cli-main-exact-', (dir) => {
    const pkgDir = path.join(dir, 'pkg');
    fs.mkdirSync(pkgDir, { recursive: true });
    writeSizedFile(path.join(pkgDir, 'game.js'), 4194304);
    const passRes = runCli(['--dir', pkgDir]);
    assert.equal(passRes.status, 0, passRes.stdout + passRes.stderr);

    writeSizedFile(path.join(pkgDir, 'game.js'), 4194305);
    const failRes = runCli(['--dir', pkgDir]);
    assert.equal(failRes.status, 1, `expected exit 1 on size over-limit, got ${failRes.status}\n${failRes.stdout}\n${failRes.stderr}`);
    assert.match(failRes.stdout, /verdict=FAIL exitCode=1/);
    assert.match(failRes.stdout, /MAIN_PACKAGE_OVER_LIMIT/);
    assert.match(failRes.stdout, /4194305/);
    assert.match(failRes.stdout, /overBy=1/);
    assert.match(failRes.stderr, /FAIL/);
  });
});

test('④ CLI total 31,457,280 exact passes and 31,457,281 exits 1', () => {
  withTempDir('m85-cli-total-exact-', (dir) => {
    const pkgDir = path.join(dir, 'pkg');
    writeJson(path.join(pkgDir, 'game.json'), {
      subpackages: ['s1', 's2', 's3', 's4', 's5', 's6', 's7'].map((s) => ({ root: s, name: s })),
    });
    const manifestBytes = fs.statSync(path.join(pkgDir, 'game.json')).size;
    writeSizedFile(path.join(pkgDir, 'main.js'), 2 * MiB - manifestBytes);
    for (const s of ['s1', 's2', 's3', 's4', 's5', 's6', 's7']) {
      writeSizedFile(path.join(pkgDir, s, 'part.air1'), 4 * MiB);
    }

    const jsonOut = path.join(dir, 'total-pass.json');
    let res = runCli(['--dir', pkgDir, '--json', jsonOut]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(JSON.parse(fs.readFileSync(jsonOut, 'utf8')).actual.totalBytes, 31457280);

    writeSizedFile(path.join(pkgDir, 's1', 'extra.byte'), 1);
    res = runCli(['--dir', pkgDir, '--json', path.join(dir, 'total-fail.json')]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    const failJson = JSON.parse(fs.readFileSync(path.join(dir, 'total-fail.json'), 'utf8'));
    assert.equal(failJson.pass, false);
    assert.equal(failJson.exitCode, 1);
    assert.equal(failJson.actual.totalBytes, 31457281);
    assert.ok(failJson.failures.some((f) => f.code === 'TOTAL_PACKAGE_OVER_LIMIT' && f.overBy === 1));
  });
});

test('④ CLI independent subpackage over 4 MiB exits 1 while main and total stay well below limits', () => {
  withTempDir('m85-cli-indep-', (dir) => {
    const pkgDir = path.join(dir, 'pkg');
    writeJson(path.join(pkgDir, 'game.json'), { subpackages: [{ root: 'standalone', name: 'solo', independent: true }] });
    writeSizedFile(path.join(pkgDir, 'game.js'), 2048);
    writeSizedFile(path.join(pkgDir, 'standalone', 'core.air1'), 4 * MiB);
    let res = runCli(['--dir', pkgDir]);
    assert.equal(res.status, 0, res.stdout + res.stderr);

    writeSizedFile(path.join(pkgDir, 'standalone', 'extra.air1'), MiB);
    res = runCli(['--dir', pkgDir]);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /INDEPENDENT_SUBPACKAGE_OVER_LIMIT/);
    assert.match(res.stdout, /\[PASS\] total/);
  });
});

test('④ CLI normal subpackage is uncapped (>4 MiB passes); total >30 MiB exits 1 with NO CLI bypass flag (ADR-029)', () => {
  withTempDir('m85-cli-normal-uncapped-', (dir) => {
    const pkgDir = path.join(dir, 'pkg');
    writeJson(path.join(pkgDir, 'game.json'), { subpackages: [{ root: 'games/big', name: 'big' }] });
    writeSizedFile(path.join(pkgDir, 'game.js'), 1024);
    writeSizedFile(path.join(pkgDir, 'games', 'big', 'data.air1'), 5 * MiB);

    // 普通分包无单包上限：5 MiB 普通分包（总包 <30 MiB）通过
    const ok = runCli(['--dir', pkgDir]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /verdict=PASS/);

    // 总包超过官方 30 MiB 硬限：fail
    writeSizedFile(path.join(pkgDir, 'games', 'big', 'extra.air1'), 26 * MiB);
    const res = runCli(['--dir', pkgDir]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /TOTAL_PACKAGE_OVER_LIMIT/);

    // 尝试用 CLI 参数绕过限制必须被拒绝（exit 2）
    for (const bypass of ['--allow-subpackage-over-budget', '--limits', '--force', '--warn-only']) {
      const b = runCli(['--dir', pkgDir, bypass]);
      assert.equal(b.status, 2, `bypass flag ${bypass} must be rejected, got ${b.status}`);
    }
  });
});

test('⑤ CLI rejects malicious/invalid manifests and CLI misuse with exit code 2 and error JSON', () => {
  withTempDir('m85-cli-bad-manifest-', (dir) => {
    const pkgDir = path.join(dir, 'pkg');
    writeSizedFile(path.join(pkgDir, 'game.js'), 100);

    const badManifests = [
      { subpackages: [{ root: '../outside' }] },
      { subpackages: [{ root: '/abs' }] },
      { subpackages: [{ root: 'C:\\evil' }] },
      { subpackages: {} },
      { subpackages: 'not-an-array' },
      { subpackages: null },
      { subpackages: [{ root: 'a', independent: 'false' }] },
      { subpackages: [{ root: 'games/a' }, { root: 'games/a/nested' }] },
      { subpackages: [{ root: 'a' }], subPackages: [{ root: 'b' }] },
      { subpackages: [{ root: '' }] },
    ];

    for (let i = 0; i < badManifests.length; i += 1) {
      const mPath = path.join(dir, `bad-${i}.json`);
      writeJson(mPath, badManifests[i]);
      const jsonOut = path.join(dir, `err-${i}.json`);
      const res = runCli(['--dir', pkgDir, '--manifest', mPath, '--json', jsonOut]);
      assert.equal(res.status, 2, `manifest ${i} (${JSON.stringify(badManifests[i])}) must exit 2, got ${res.status}`);
      assert.match(res.stderr, /STRUCTURAL\/INPUT ERROR/);
      assert.equal(fs.existsSync(jsonOut), true);
      const parsed = JSON.parse(fs.readFileSync(jsonOut, 'utf8'));
      assert.equal(parsed.pass, false);
      assert.equal(parsed.exitCode, 2);
      assert.ok(parsed.error && typeof parsed.error.message === 'string');
    }

    // 语法损坏 JSON
    const syntaxBad = path.join(dir, 'syntax-bad.json');
    fs.writeFileSync(syntaxBad, '{ "subpackages": [ ', 'utf8');
    assert.equal(runCli(['--dir', pkgDir, '--manifest', syntaxBad]).status, 2);

    // 缺 --dir/--zip
    assert.equal(runCli([]).status, 2);
    // --dir 与 --zip 同时指定
    const zipPath = path.join(dir, 't.zip');
    fs.writeFileSync(zipPath, makeTinyZip([{ name: 'game.js', data: 'x' }]));
    assert.equal(runCli(['--dir', pkgDir, '--zip', zipPath]).status, 2);
    // --dir 不存在
    assert.equal(runCli(['--dir', path.join(dir, 'does-not-exist')]).status, 2);
    // 未知 flag
    assert.equal(runCli(['--dir', pkgDir, '--unknown']).status, 2);
    // 缺 flag 值
    assert.equal(runCli(['--dir']).status, 2);
    // --help
    const help = runCli(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage:/);
    assert.match(help.stdout, /4,194,304/);
  });
});

test('④⑥ CLI --zip mode passes on valid zip, exits 1 on oversized zip, exits 2 on Zip Slip / bad zip', () => {
  withTempDir('m85-cli-zip-', (dir) => {
    const goodZip = path.join(dir, 'good.zip');
    fs.writeFileSync(goodZip, makeTinyZip([
      { name: 'game.json', data: JSON.stringify({ subpackages: [{ root: 'pkgA/' }] }) },
      { name: 'game.js', data: Buffer.alloc(100000, 0x61) },
      { name: 'pkgA/game.air1', data: Buffer.alloc(500000, 0x00), method: 0 },
      { name: 'pkgB/neighbor.js', data: Buffer.alloc(222) },
    ]));
    const goodJson = path.join(dir, 'good.json');
    let res = runCli(['--zip', goodZip, '--json', goodJson]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const goodReport = JSON.parse(fs.readFileSync(goodJson, 'utf8'));
    assert.equal(goodReport.pass, true);
    assert.equal(goodReport.actual.subpackages[0].bytes, 500000);
    assert.equal(goodReport.actual.mainBytes, 100000 + 222 + Buffer.byteLength(JSON.stringify({ subpackages: [{ root: 'pkgA/' }] })));
    assert.equal(goodReport.zipMeta.fileCount, 4);

    const bigZip = path.join(dir, 'big.zip');
    fs.writeFileSync(bigZip, makeTinyZip([
      { name: 'game.js', data: Buffer.alloc(4194305, 0x00), method: 0 },
    ]));
    res = runCli(['--zip', bigZip]);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /MAIN_PACKAGE_OVER_LIMIT/);

    const slipZip = path.join(dir, 'slip.zip');
    fs.writeFileSync(slipZip, makeTinyZip([
      { name: '../outside.txt', data: 'pwned' },
    ]));
    res = runCli(['--zip', slipZip]);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /STRUCTURAL\/INPUT ERROR/);

    const garbageZip = path.join(dir, 'garbage.zip');
    fs.writeFileSync(garbageZip, Buffer.from('PK\x03\x04 not a real zip'));
    assert.equal(runCli(['--zip', garbageZip]).status, 2);

    assert.equal(fs.existsSync(path.join(dir, 'outside.txt')), false);
  });
});

test('④ CLI independent subpackage requiring main-package JS exits 1 per docs/07:27,51', () => {
  withTempDir('m85-cli-indep-ref-', (dir) => {
    const pkgDir = path.join(dir, 'pkg');
    writeJson(path.join(pkgDir, 'game.json'), { subpackages: [{ root: 'solo', name: 'solo', independent: true }] });
    fs.writeFileSync(path.join(pkgDir, 'game.js'), 'module.exports = {};');
    writeSizedFile(path.join(pkgDir, 'shared.js'), 1024);
    writeJson(path.join(pkgDir, 'solo', 'game.json'), { name: 'solo' });
    fs.writeFileSync(path.join(pkgDir, 'solo', 'main.js'), 'const s = require("../shared.js");\nmodule.exports = s;\n', 'utf8');

    const res = runCli(['--dir', pkgDir]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /INDEPENDENT_SUBPACKAGE_EXTERNAL_REF/);
    assert.match(res.stdout, /independent self-containment scan: performed=true/);
  });
});
