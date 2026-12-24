import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';

import { crc32, parseZipArchive, readZipEntryData, ZipPackageError } from '../../tools/wx-package-gate/zip-reader.mjs';
import {
  evaluateWxPackageSizes,
  inspectWxPackageZip,
  runPackageGate,
} from '../../tools/wx-package-gate/package-gate.mjs';

const MiB = 1024 * 1024;

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

function buildZip(entries, options = {}) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const rawName = Buffer.from(entry.name, 'utf8');
    const isDir = entry.name.endsWith('/');
    const data = entry.data !== undefined
      ? (Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8'))
      : Buffer.alloc(0);
    const method = entry.method !== undefined ? entry.method : (isDir ? 0 : 8);
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const crc = entry.crcOverride !== undefined ? entry.crcOverride : crc32(data);
    const flags = entry.flags !== undefined ? entry.flags : (0x0800 | (entry.dataDescriptor ? 0x0008 : 0));
    const defaultModeWord = isDir ? (0o40755 << 16) : (0o100644 << 16);
    const defaultDosAttr = isDir ? 0x10 : 0x00;
    const externalAttrs = entry.externalAttrs !== undefined
      ? entry.externalAttrs
      : ((defaultModeWord | defaultDosAttr) >>> 0);
    const localExtra = Buffer.alloc(0);
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt32LE(entry.dataDescriptor ? 0 : crc, 14);
    localHeader.writeUInt32LE(entry.dataDescriptor ? 0 : compressed.length, 18);
    localHeader.writeUInt32LE(entry.dataDescriptor ? 0 : data.length, 22);
    localHeader.writeUInt16LE(rawName.length, 26);
    localHeader.writeUInt16LE(localExtra.length, 28);

    const localPieces = [localHeader, rawName, localExtra, compressed];
    if (entry.dataDescriptor) {
      const dd = Buffer.alloc(16);
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(compressed.length, 8);
      dd.writeUInt32LE(data.length, 12);
      localPieces.push(dd);
    }
    chunks.push(...localPieces);
    const localLength = localPieces.reduce((sum, b) => sum + b.length, 0);

    const centralExtra = Buffer.alloc(0);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(entry.hostOs !== undefined ? (entry.hostOs << 8) | 20 : (3 << 8) | 20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(rawName.length, 28);
    cd.writeUInt16LE(centralExtra.length, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(externalAttrs, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, rawName, centralExtra);
    offset += localLength;
  }

  const cdBuffer = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  const comment = Buffer.from(options.comment || '', 'utf8');
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...chunks, cdBuffer, eocd, comment]);
}

test('ZIP stored + deflate + data-descriptor entries parse, verify CRC32, and run size gate', () => {
  withTempDir('m85-zip-basic-', (dir) => {
    const zipPath = path.join(dir, 'pkg.zip');
    const zipBuffer = buildZip([
      { name: 'game.json', data: JSON.stringify({ subpackages: [{ root: 'games/box/', name: 'box' }, { root: 'indie', independent: true }] }), method: 0 },
      { name: 'game.js', data: Buffer.alloc(200000, 0x61), dataDescriptor: true },
      { name: 'games/box/game.air1', data: Buffer.alloc(1024 * 1024, 0x00), method: 8 },
      { name: 'games/box2/not-in-box.js', data: Buffer.alloc(1234, 1), method: 0 },
      { name: 'indie/main.js', data: 'console.log(1);', dataDescriptor: true },
      { name: 'games/box/empty-dir/', method: 0 },
    ], { comment: 'wx upload test' });
    fs.writeFileSync(zipPath, zipBuffer);

    const inspection = inspectWxPackageZip(zipPath);
    assert.equal(inspection.zipMeta.fileCount, 5);
    assert.equal(inspection.zipMeta.comment, 'wx upload test');
    assert.equal(inspection.stats.mainBytes, 200000 + 1234 + Buffer.byteLength(JSON.stringify({ subpackages: [{ root: 'games/box/', name: 'box' }, { root: 'indie', independent: true }] })));
    assert.equal(inspection.stats.subpackages[0].root, 'games/box');
    assert.equal(inspection.stats.subpackages[0].bytes, 1024 * 1024);
    assert.equal(inspection.stats.independentSubpackages.length, 1);
    assert.equal(inspection.stats.independentSubpackages[0].bytes, Buffer.byteLength('console.log(1);'));

    const result = evaluateWxPackageSizes(inspection);
    assert.equal(result.pass, true);
    assert.equal(result.zipMeta.fileCount, 5);
  });
});

test('ZIP mode handles archive-root prefix wrapping (top-level folder) and external manifest override path', () => {
  withTempDir('m85-zip-wrap-', (dir) => {
    const zipPath = path.join(dir, 'wrapped.zip');
    const innerManifestText = JSON.stringify({ subpackages: [{ root: 'sub' }] });
    fs.writeFileSync(zipPath, buildZip([
      { name: 'release/game.json', data: innerManifestText },
      { name: 'release/main.js', data: Buffer.alloc(50) },
      { name: 'release/sub/a.air1', data: Buffer.alloc(300) },
    ]));
    // 自动识别唯一顶层包裹目录 release/ 并以其 game.json 的 root 为相对基准
    const auto = runPackageGate({ zip: zipPath });
    assert.equal(auto.pass, true);
    assert.equal(auto.zipMeta.wrapperPrefix, 'release/');
    assert.equal(auto.actual.subpackages[0].bytes, 300);
    assert.equal(auto.actual.mainBytes, Buffer.byteLength(innerManifestText) + 50);

    // 外部 --manifest 文件路径显式指定（root 相对 ZIP 解压根目录）
    const extManifest = path.join(dir, 'external-game.json');
    fs.writeFileSync(extManifest, JSON.stringify({ subpackages: [{ root: 'release/sub' }] }));
    const r = runPackageGate({ zip: zipPath, manifest: extManifest });
    assert.equal(r.pass, true);
    assert.equal(r.actual.subpackages[0].bytes, 300);
    assert.equal(r.actual.mainBytes, Buffer.byteLength(innerManifestText) + 50);
  });
});

test('ZIP manifest override by entry path inside zip works and validates structure', () => {
  withTempDir('m85-zip-manifest-entry-', (dir) => {
    const zipPath = path.join(dir, 'override.zip');
    const manifestText = JSON.stringify({ subPackages: [{ root: 'pkgX/' }] });
  fs.writeFileSync(zipPath, buildZip([
      { name: 'config/custom.json', data: manifestText },
      { name: 'pkgX/a.js', data: Buffer.alloc(77) },
      { name: 'main.js', data: Buffer.alloc(33) },
    ]));
    const r = runPackageGate({ zip: zipPath, manifest: 'config/custom.json' });
    assert.equal(r.actual.subpackages.length, 1);
    assert.equal(r.actual.subpackages[0].root, 'pkgX');
    assert.equal(r.actual.subpackages[0].bytes, 77);
    assert.equal(r.actual.mainBytes, 33 + Buffer.byteLength(manifestText));
  });
});

test('ZIP fails hard on size over-limit (independent sub >4 MiB even when compressed tiny)', () => {
  withTempDir('m85-zip-over-', (dir) => {
    const zipPath = path.join(dir, 'over.zip');
    // 4.2 MiB 全零 deflate 后只有 ~4 KB，压缩包极小但未压缩字节超限 —— 必须按解压后/未压缩字节 fail（docs/07:72）
    const bigZeros = Buffer.alloc(Math.floor(4.2 * MiB), 0);
    fs.writeFileSync(zipPath, buildZip([
      { name: 'game.json', data: JSON.stringify({ subpackages: [{ root: 'indie', independent: true }] }) },
      { name: 'indie/blob.bin', data: bigZeros },
    ]));
    const archive = parseZipArchive(zipPath);
    assert.ok(archive.compressedBytes < 100 * 1024, `expected tiny compressed payload, got ${archive.compressedBytes}`);
    const r = runPackageGate({ zip: zipPath });
    assert.equal(r.pass, false);
    assert.equal(r.exitCode, 1);
    assert.equal(r.failures[0].code, 'INDEPENDENT_SUBPACKAGE_OVER_LIMIT');
  });
});

test('ZIP rejects Zip Slip traversal, absolute paths, backslash traversal, and drive letters', () => {
  withTempDir('m85-zip-slip-', (dir) => {
    const badNames = [
      '../evil.js',
      'pkg/../../evil.js',
      '..\\evil.js',
      '/abs/evil.js',
      'C:/evil.js',
      'C:\\evil.js',
      '//server/share/evil.js',
      'a/./../../b.js',
      'pkg/\0evil.js',
    ];
    for (let i = 0; i < badNames.length; i += 1) {
      const zipPath = path.join(dir, `slip-${i}.zip`);
      fs.writeFileSync(zipPath, buildZip([{ name: badNames[i], data: 'x' }]));
      assert.throws(
        () => parseZipArchive(zipPath),
        (err) => err instanceof ZipPackageError,
        `expected ZipPackageError for ${JSON.stringify(badNames[i])}`,
      );
      assert.throws(() => runPackageGate({ zip: zipPath }), (err) => err instanceof Error);
    }
    assert.equal(fs.existsSync(path.join(dir, '..', 'evil.js')), false);
  });
});

test('ZIP rejects corrupt CRC32, truncated archives, symlink entries, duplicate paths, and overlapping roots', () => {
  withTempDir('m85-zip-bad-', (dir) => {
    const crcZip = path.join(dir, 'bad-crc.zip');
    fs.writeFileSync(crcZip, buildZip([
      { name: 'game.js', data: Buffer.alloc(1000, 0x42), method: 0, crcOverride: 0x12345678 },
    ]));
    assert.throws(() => inspectWxPackageZip(crcZip), (err) => err instanceof ZipPackageError && /CRC32/.test(err.message));

    const validZip = buildZip([{ name: 'game.js', data: 'hello world' }]);
    const truncPath = path.join(dir, 'truncated.zip');
    fs.writeFileSync(truncPath, validZip.subarray(0, validZip.length - 10));
    assert.throws(() => parseZipArchive(truncPath), (err) => err instanceof ZipPackageError);

    // 篡改 local header offset 越界（在 EOCD 前的中央目录 localHeaderOffset 字段 +42）
    const badOffsetBuf = Buffer.from(validZip);
    const cdIndex = badOffsetBuf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    badOffsetBuf.writeUInt32LE(0x7fffffff, cdIndex + 42);
    const badOffsetPath = path.join(dir, 'bad-offset.zip');
    fs.writeFileSync(badOffsetPath, badOffsetBuf);
    assert.throws(() => inspectWxPackageZip(badOffsetPath), (err) => err instanceof ZipPackageError);

    // Unix symlink mode S_IFLNK = 0o120777 → (0o120777 << 16) >>> 0
    const symlinkZip = path.join(dir, 'symlink.zip');
    fs.writeFileSync(symlinkZip, buildZip([
      { name: 'link.js', data: '../../etc/passwd', externalAttrs: ((0o120777 << 16) >>> 0) },
    ]));
    assert.throws(() => parseZipArchive(symlinkZip), /符号链接/);

    // 重复文件路径
    const dupZip = path.join(dir, 'dup.zip');
    fs.writeFileSync(dupZip, buildZip([
      { name: 'a.js', data: '1' },
      { name: './a.js', data: '2' },
    ]));
    assert.throws(() => parseZipArchive(dupZip), /重复/);

    // 文件作为另一文件的父目录冲突
    const conflictZip = path.join(dir, 'conflict.zip');
    fs.writeFileSync(conflictZip, buildZip([
      { name: 'a', data: '1' },
      { name: 'a/b.js', data: '2' },
    ]));
    assert.throws(() => parseZipArchive(conflictZip), /父目录/);

    // 包内 game.json 声明 ../ 非法分包 root
    const badManifestZip = path.join(dir, 'bad-manifest.zip');
    fs.writeFileSync(badManifestZip, buildZip([
      { name: 'game.json', data: JSON.stringify({ subpackages: [{ root: '../escape' }] }) },
    ]));
    assert.throws(() => inspectWxPackageZip(badManifestZip), /路径穿越/);
  });
});

test('ZIP entry name non-ASCII without UTF-8 flag and unsupported compression methods are rejected', () => {
  withTempDir('m85-zip-enc-', (dir) => {
    const nonAsciiNoUtf8 = buildZip([{ name: 'café.js', data: 'x' }]);
    // Clear bit 11 in both local and central flags
    nonAsciiNoUtf8.writeUInt16LE(0, 6);
    const cdIndex = nonAsciiNoUtf8.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    nonAsciiNoUtf8.writeUInt16LE(0, cdIndex + 8);
    assert.throws(() => parseZipArchive(nonAsciiNoUtf8), (err) => err instanceof ZipPackageError);

    const methodZip = buildZip([{ name: 'a.bin', data: 'abc' }]);
    const methodCdIndex = methodZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    methodZip.writeUInt16LE(14, methodCdIndex + 10); // 14 = LZMA，不支持
    assert.throws(() => parseZipArchive(methodZip), /method=14/);
  });
});

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'wx-package-gate', 'check-wx-package.mjs');

function runCliZip(zipPath) {
  return spawnSync(process.execPath, [CLI_PATH, '--zip', zipPath], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    timeout: 60000,
  });
}

// 严格按评审 review-feat-...-r1.md 给出的逐字节布局构造（local header 仅写 offset 0/14/18/22/26，无 flags/method 显式写位）
function buildReviewerExactReproZip(fileName, payload, modeWord = 0o040755, dosBits = 16) {
  const name = Buffer.from(fileName);
  const crc = crc32(payload);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt32LE(crc, 14);
  lh.writeUInt32LE(payload.length, 18);
  lh.writeUInt32LE(payload.length, 22);
  lh.writeUInt16LE(name.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE((3 << 8) | 20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(payload.length, 20);
  cd.writeUInt32LE(payload.length, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt32LE((((modeWord << 16) | dosBits) >>> 0), 38);
  cd.writeUInt32LE(0, 42);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length + name.length, 12);
  eocd.writeUInt32LE(30 + name.length + payload.length, 16);
  return Buffer.concat([lh, name, payload, cd, name, eocd]);
}

function buildReviewerLiteralReproZip(fileName, payload, modeWord = 0o040755, dosBits = 16) {
  // 逐字节还原评审脚本原文：cdSize 写了 cd.length(46) 且未写 cdOffset(+16=0)
  const name = Buffer.from(fileName);
  const crc = crc32(payload);
  const lh = Buffer.alloc(30);
  lh.writeUInt32LE(0x04034b50, 0);
  lh.writeUInt16LE(20, 4);
  lh.writeUInt32LE(crc, 14);
  lh.writeUInt32LE(payload.length, 18);
  lh.writeUInt32LE(payload.length, 22);
  lh.writeUInt16LE(name.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE((3 << 8) | 20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt32LE(crc, 16);
  cd.writeUInt32LE(payload.length, 20);
  cd.writeUInt32LE(payload.length, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt32LE((((modeWord << 16) | dosBits) >>> 0), 38);
  cd.writeUInt32LE(0, 42);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(30 + name.length + payload.length, 16);
  eocd.writeUInt32LE(0, 16);
  return Buffer.concat([lh, name, payload, cd, name, eocd]);
}

test('P1-1 ① reviewer exact repro: game.js without trailing slash + S_IFDIR 5MiB payload now exits 2 (never 0 B / exit 0)', () => {
  withTempDir('m85-p1-repro-', (dir) => {
    const zipPath = path.join(dir, 'repro.zip');
    const payload = Buffer.alloc(5 * 1024 * 1024, 0x41);
    fs.writeFileSync(zipPath, buildReviewerExactReproZip('game.js', payload));

    const res = runCliZip(zipPath);
    assert.equal(res.status, 2, `expected exit 2, got ${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}`);
    assert.match(res.stderr, /STRUCTURAL\/INPUT ERROR/);
    assert.match(res.stderr, /S_IFDIR/);

    assert.throws(
      () => runPackageGate({ zip: zipPath }),
      (err) => err instanceof ZipPackageError && /S_IFDIR/.test(err.message),
    );

    // 评审原脚本逐字节布局（EOCD cdOffset 字段留 0）：也必须 exit 2，绝不允许 0 B / exit 0 放行
    const literalZip = path.join(dir, 'literal-repro.zip');
    fs.writeFileSync(literalZip, buildReviewerLiteralReproZip('game.js', payload));
    const literalRes = runCliZip(literalZip);
    assert.equal(literalRes.status, 2, `literal reviewer repro must exit 2, got ${literalRes.status}`);
    assert.match(literalRes.stderr, /STRUCTURAL\/INPUT ERROR/);

    // 即便 payload 很小（<=4MiB），只要「无尾斜杠 + S_IFDIR」歧义，也一律 exit 2 拒绝
    const smallZip = path.join(dir, 'small-sifdir.zip');
    fs.writeFileSync(smallZip, buildReviewerExactReproZip('small.js', Buffer.alloc(100, 0x42)));
    assert.equal(runCliZip(smallZip).status, 2);

    // hostOs=0 (Windows creator) 但高 16 位写 S_IFDIR 同样拒绝
    const winHostSifdir = path.join(dir, 'win-sifdir.zip');
    fs.writeFileSync(winHostSifdir, buildZip([
      { name: 'game.js', data: payload, method: 0, hostOs: 0, externalAttrs: ((0o040755 << 16) | 0x10) >>> 0 },
    ]));
    assert.equal(runCliZip(winHostSifdir).status, 2);

    // 无尾斜杠仅带 DOS 目录属性位 0x10 同样拒绝
    const dosOnlyZip = path.join(dir, 'dos-dir.zip');
    fs.writeFileSync(dosOnlyZip, buildZip([
      { name: 'game.js', data: payload, method: 0, hostOs: 0, externalAttrs: 0x10 },
    ]));
    assert.equal(runCliZip(dosOnlyZip).status, 2);
  });
});

test('P1-1 ② directory entries with non-zero payload (stored or deflate, or S_IFREG on trailing slash) are rejected with exit 2', () => {
  withTempDir('m85-p1-dir-payload-', (dir) => {
    // 目录名带尾斜杠但携带 5MiB 非零负载（stored）
    const storedPayloadDir = path.join(dir, 'stored-payload.zip');
    fs.writeFileSync(storedPayloadDir, buildZip([
      { name: 'game.json', data: '{}' },
      { name: 'assets/', data: Buffer.alloc(5 * 1024 * 1024, 0x55), method: 0 },
    ]));
    assert.equal(runCliZip(storedPayloadDir).status, 2);
    assert.throws(() => parseZipArchive(storedPayloadDir), /uncompressedSize=/);

    // 目录名带尾斜杠但携带 5MiB 非零负载（deflate 压缩后极小，uSize=5MiB）
    const deflatePayloadDir = path.join(dir, 'deflate-payload.zip');
    fs.writeFileSync(deflatePayloadDir, buildZip([
      { name: 'assets/', data: Buffer.alloc(5 * 1024 * 1024, 0x55), method: 8 },
    ]));
    assert.equal(runCliZip(deflatePayloadDir).status, 2);

    // 声明 uSize=0 但 deflate 流里塞了非零数据（伪造声明）
    const fakeEmptyZip = path.join(dir, 'fake-empty.zip');
    const forgedBuf = buildZip([{ name: 'hidden/', data: Buffer.from('SECRET'), method: 8 }]);
    // 把中央目录的 uncompressedSize (+24) 与 local header (+22) 篡改为 0
    forgedBuf.writeUInt32LE(0, 22);
    const cdIdx = forgedBuf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    forgedBuf.writeUInt32LE(0, cdIdx + 24);
    fs.writeFileSync(fakeEmptyZip, forgedBuf);
    assert.equal(runCliZip(fakeEmptyZip).status, 2);

    // 根目录项 './' 携带非零负载 → exit 2
    const rootDotSlashPayload = path.join(dir, 'dot-payload.zip');
    fs.writeFileSync(rootDotSlashPayload, buildZip([
      { name: './', data: 'unexpected-bytes', method: 0 },
    ]));
    assert.equal(runCliZip(rootDotSlashPayload).status, 2);

    // 根目录项 './' 但声明 S_IFREG → exit 2
    const rootDotSlashReg = path.join(dir, 'dot-sifreg.zip');
    fs.writeFileSync(rootDotSlashReg, buildZip([
      { name: './', method: 0, externalAttrs: (0o100644 << 16) >>> 0 },
    ]));
    assert.equal(runCliZip(rootDotSlashReg).status, 2);

    // 有尾斜杠但声明 S_IFREG → exit 2
    const slashWithReg = path.join(dir, 'slash-sifreg.zip');
    fs.writeFileSync(slashWithReg, buildZip([
      { name: 'fakedir/', method: 0, externalAttrs: ((0o100644 << 16)) >>> 0 },
    ]));
    assert.equal(runCliZip(slashWithReg).status, 2);
  });
});
test('P1-1 ③ legitimate directory entries from Python zipfile (hostOs=0, externalAttrs=0 or mode-only, deflate cSize=2) are accepted', () => {
  withTempDir('m85-p1-normal-dirs-', (dir) => {
    const zipPath = path.join(dir, 'normal-python-like.zip');
    const gameJson = JSON.stringify({ subpackages: [{ root: 'pkgA/' }] });
    fs.writeFileSync(zipPath, buildZip([
      { name: 'game.json', data: gameJson, method: 0, hostOs: 0, externalAttrs: (0o600 << 16) >>> 0 },
      { name: 'pkgA/', data: Buffer.alloc(0), method: 0, hostOs: 0, externalAttrs: 0 },
      { name: 'pkgA/nested/', data: Buffer.alloc(0), method: 8, hostOs: 0, externalAttrs: 0 },
      { name: 'assets/', data: Buffer.alloc(0), method: 8, hostOs: 0, externalAttrs: 0x41fd0010 },
      { name: 'pkgA/code.js', data: 'console.log(1);', method: 8, hostOs: 0, externalAttrs: (0o600 << 16) >>> 0 },
    ]));

    const r = runPackageGate({ zip: zipPath });
    assert.equal(r.pass, true, JSON.stringify(r.failures));
    assert.equal(r.actual.subpackages[0].bytes, Buffer.byteLength('console.log(1);'));
    assert.equal(r.actual.mainBytes, Buffer.byteLength(gameJson));
  });
});

test('P1-1 ④ root empty directory entry "./" is allowed and counted as 0 bytes', () => {
  withTempDir('m85-p1-root-dot-', (dir) => {
    const zipPath = path.join(dir, 'root-dot.zip');
    fs.writeFileSync(zipPath, buildZip([
      { name: './', method: 0, hostOs: 0, externalAttrs: 0x41fd0010 },
      { name: '././', method: 8, hostOs: 3, externalAttrs: ((0o40775 << 16) | 0x10) >>> 0 },
      { name: 'game.js', data: 'ok', method: 0 },
    ]));
    const r = runPackageGate({ zip: zipPath });
    assert.equal(r.pass, true);
    assert.equal(r.actual.mainBytes, 2);
    assert.equal(r.breakdown.fileCount, 1);
  });
});

test('P2-1 deflate method=8 zero-byte files (Python zipfile ZIP_DEFLATED empty.js) pass cleanly and count as 0 bytes', () => {
  withTempDir('m85-p2-empty-deflate-', (dir) => {
    const zipPath = path.join(dir, 'empty-deflate.zip');
    const manifestText = JSON.stringify({ subpackages: [{ root: 'sub' }] });
    fs.writeFileSync(zipPath, buildZip([
      { name: 'game.json', data: manifestText, method: 8, hostOs: 0, externalAttrs: (0o600 << 16) >>> 0 },
      { name: 'game.js', data: Buffer.from('console.log(1);'), method: 8 },
      { name: 'empty.js', data: Buffer.alloc(0), method: 8 },
      { name: 'sub/empty.air1', data: Buffer.alloc(0), method: 8 },
    ]));

    const archive = parseZipArchive(zipPath);
    const emptyEntry = archive.files.find((f) => f.path === 'empty.js');
    assert.equal(emptyEntry.method, 8);
    assert.equal(emptyEntry.uncompressedSize, 0);
    assert.ok(emptyEntry.compressedSize > 0, 'deflate empty stream should have compressed bytes');
    assert.equal(readZipEntryData(archive, emptyEntry).length, 0);

    const r = runPackageGate({ zip: zipPath });
    assert.equal(r.pass, true, JSON.stringify(r.failures));
    assert.equal(r.actual.mainBytes, Buffer.byteLength(manifestText) + Buffer.byteLength('console.log(1);'));

    const cliRes = runCliZip(zipPath);
    assert.equal(cliRes.status, 0, `expected exit 0, got ${cliRes.status}: ${cliRes.stderr}`);

    const fakeEmptyFile = path.join(dir, 'fake-empty-file.zip');
    const fbuf = buildZip([{ name: 'bad.js', data: Buffer.from('NONZERO-DATA'), method: 8 }]);
    fbuf.writeUInt32LE(0, 22);
    const cdIdx2 = fbuf.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    fbuf.writeUInt32LE(0, cdIdx2 + 24);
    fs.writeFileSync(fakeEmptyFile, fbuf);
    assert.throws(() => inspectWxPackageZip(fakeEmptyFile));
    assert.equal(runCliZip(fakeEmptyFile).status, 2);
  });
});
