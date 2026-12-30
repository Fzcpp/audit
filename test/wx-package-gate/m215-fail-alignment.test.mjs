import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_LIMITS,
  evaluateIndependentReferences,
  evaluateWxPackageSizes,
  extractStaticModuleSpecifiers,
  inspectWxPackageDir,
  inspectWxPackageFiles,
  normalizeLimits,
  parseSubpackages,
  runPackageGate,
} from '../../tools/wx-package-gate/package-gate.mjs';
import { formatPackageGateReport } from '../../tools/wx-package-gate/package-gate.mjs';
import { crc32 } from '../../tools/wx-package-gate/zip-reader.mjs';

const MiB = 1024 * 1024;
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'wx-package-gate', 'check-wx-package.mjs');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

test('M215 硬门阈值不可经编程 API limits 放宽（仅允许收紧；4MiB/30MiB/独立4MiB 上限不可超；普通分包上限已按 ADR-029 移除）', () => {
  const overMainFiles = [
    { path: 'game.js', bytes: 5 * MiB },
  ];
  const overMainInspection = inspectWxPackageFiles(overMainFiles);

  assert.throws(
    () => evaluateWxPackageSizes(overMainInspection, { limits: { mainBytes: 6 * MiB } }),
    (err) => err && (err.code === 'LIMITS_RELAXATION_FORBIDDEN' || err.code === 'INVALID_LIMITS'),
    'evaluateWxPackageSizes 不得接受 mainBytes > 4 MiB 的放宽',
  );
  assert.throws(
    () => normalizeLimits({ totalBytes: 31 * MiB }),
    (err) => err && (err.code === 'LIMITS_RELAXATION_FORBIDDEN' || err.code === 'INVALID_LIMITS'),
  );
  assert.throws(
    () => normalizeLimits({ independentSubpackageBytes: 5 * MiB }),
    (err) => err && (err.code === 'LIMITS_RELAXATION_FORBIDDEN' || err.code === 'INVALID_LIMITS'),
  );
  assert.throws(
    () => normalizeLimits({ subpackageBytes: 5 * MiB }),
    (err) => err && err.code === 'INVALID_LIMITS',
    'normal subpackage cap key was removed (ADR-029); overrides are rejected as unknown keys',
  );
  assert.throws(() => normalizeLimits({ mainbyte: 1 }), /未知|INVALID_LIMITS|limits/i);

  // 收紧仍然合法
  const tighter = evaluateWxPackageSizes(inspectWxPackageFiles([{ path: 'game.js', bytes: 1000 }]), { limits: { mainBytes: 999 } });
  assert.equal(tighter.pass, false);
  assert.equal(tighter.limits.mainBytes, 999);
  assert.equal(tighter.exitCode, 1);

  // runPackageGate 编程入口同样不得放宽
  withTempDir('m215-run-gate-limits-', (dir) => {
    writeFile(path.join(dir, 'game.js'), Buffer.alloc(5 * MiB, 0x61));
    assert.throws(
      () => runPackageGate({ dir, limits: { mainBytes: 10 * MiB } }),
      (err) => err && (err.code === 'LIMITS_RELAXATION_FORBIDDEN' || err.code === 'INVALID_LIMITS'),
    );
    const normal = runPackageGate({ dir });
    assert.equal(normal.pass, false);
    assert.equal(normal.exitCode, 1);
    assert.deepEqual(normal.limits, DEFAULT_LIMITS);
  });
});

test('M215 独立分包自包含扫描未执行（纯 {path,bytes} 无 readText）时不得盲判 PASS', () => {
  const result = evaluateWxPackageSizes(inspectWxPackageFiles([
    { path: 'game.js', bytes: 100 },
    { path: 'indie/main.js', bytes: 200 },
  ], { manifest: { subpackages: [{ root: 'indie', name: 'indie', independent: true }] } }));

  assert.equal(result.independentReferences.performed, false, '纯清单确实无法执行文本扫描');
  assert.equal(result.pass, false, `未验证独立分包自包含约束不得 PASS：${JSON.stringify(result.failures)}`);
  assert.equal(result.exitCode, 1);
  assert.ok(result.failures.some((f) => f.code === 'INDEPENDENT_SUBPACKAGE_SCAN_NOT_PERFORMED'));
  assert.equal(result.actual.independentSubpackages[0].pass, false);
});

test('M215 独立分包自包含扫描不误伤字符串/注释里的 require 字样，且拦截主包资源文件引用', () => {
  const subs = [{ root: 'indie', rootPrefix: 'indie/', name: 'indie', independent: true }];
  const files = [
    { path: 'shared.js', bytes: 10, ownerType: 'main' },
    { path: 'assets/icon.png', bytes: 100, ownerType: 'main' },
    {
      path: 'indie/a.js',
      bytes: 100,
      ownerType: 'independent-subpackage',
      readText: () => [
        "// require('../shared.js') in comment — not a real dependency",
        "/* import('../shared.js') in block comment */",
        'const doc = "require(\'../shared.js\') inside a string literal";',
        'export const k = 1;',
        'const label = " from ";',
        "const local = require('./local.js');",
      ].join('\n'),
    },
    { path: 'indie/local.js', bytes: 10, ownerType: 'independent-subpackage', readText: () => 'module.exports = {};' },
    {
      path: 'indie/b.js',
      bytes: 100,
      ownerType: 'independent-subpackage',
      readText: () => 'const img = wx.createImage("../assets/icon.png");',
    },
  ];

  const r = evaluateIndependentReferences(files, subs);
  assert.equal(r.performed, true);
  assert.equal(r.violations.some((v) => v.file === 'indie/a.js'), false, `字符串/注释不得触发独立分包误报：${JSON.stringify(r.violations)}`);
  assert.ok(r.violations.some((v) => v.file === 'indie/b.js' && v.resolvedTarget === 'assets/icon.png'),
    `独立分包引用主包资源文件必须拦截（docs/07:27,51）：${JSON.stringify(r.violations)}`);

  // extractStaticModuleSpecifiers 本身不跨语句/字符串误提取，但保留模板与动态 import 支持
  const specs = extractStaticModuleSpecifiers([
    'const s = "require(\'../fake.js\')";',
    '// require("../fake2.js")',
    'export const a = 1; const b = " from "; foo("./not-a-dep");',
    "import('../real.js');",
    "export { x } from './dep.js';",
    "import(`./tpl.js`);",
  ].join('\n'));
  assert.deepEqual([...specs].sort(), ['../real.js', './dep.js', './tpl.js'].sort());

  // ZIP 包裹目录 + --manifest 指向 ZIP 内 game.json 时分包归属仍正确
  withTempDir('m215-wrap-manifest-', (dir) => {
    const entries = [
      { name: 'release/game.json', data: Buffer.from(JSON.stringify({ subpackages: [{ root: 'sub' }] })) },
      { name: 'release/sub/a.bin', data: Buffer.alloc(300, 1) },
      { name: 'release/game.js', data: Buffer.alloc(50, 2) },
    ];
    const chunks = []; const central = []; let offset = 0;
    for (const e of entries) {
      const name = Buffer.from(e.name);
      const crc = crc32(e.data);
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
      lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(e.data.length, 18); lh.writeUInt32LE(e.data.length, 22);
      lh.writeUInt16LE(name.length, 26);
      chunks.push(lh, name, e.data);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8);
      cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(e.data.length, 20); cd.writeUInt32LE(e.data.length, 24);
      cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
      central.push(cd, name);
      offset += 30 + name.length + e.data.length;
    }
    const cdBuf = Buffer.concat(central);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
    const zipPath = path.join(dir, 'w.zip');
    fs.writeFileSync(zipPath, Buffer.concat([...chunks, cdBuf, eocd]));

    const r = runPackageGate({ zip: zipPath, manifest: 'release/game.json' });
    assert.equal(r.pass, true, JSON.stringify(r.failures));
    assert.equal(r.actual.subpackages[0].bytes, 300);
    assert.equal(r.zipMeta.wrapperPrefix, 'release/');
  });
});

test('M215 --dir 对符号链接/junction 拒绝（exit 2），且评估层遇 symlinkEntries 非空不判 PASS', () => {
  withTempDir('m215-symlink-', (dir) => {
    const outsideDir = path.join(dir, 'outside-dir');
    writeFile(path.join(outsideDir, 'secret.js'), 'module.exports = 1;');
    const pkgDir = path.join(dir, 'pkg');
    fs.mkdirSync(pkgDir, { recursive: true });
    writeFile(path.join(pkgDir, 'game.js'), 'console.log(1);');
    // Windows 无管理员权限也可建 junction（同 M185-F4），entry.isSymbolicLink() 为 true
    fs.symlinkSync(outsideDir, path.join(pkgDir, 'linked-dir'), 'junction');

    const res = spawnSync(process.execPath, [CLI_PATH, '--dir', pkgDir], { cwd: AUDIT_DIR, encoding: 'utf8' });
    assert.equal(res.status, 2, `包内符号链接/junction 必须 exit 2：status=${res.status}\n${res.stdout}\n${res.stderr}`);
    assert.throws(() => inspectWxPackageDir(pkgDir));

    // 即便调用方手工塞入 symlinkEntries，evaluateWxPackageSizes 也不判 PASS
    const manual = inspectWxPackageFiles([{ path: 'game.js', bytes: 10 }]);
    manual.symlinkEntries = ['linked.js'];
    const r = evaluateWxPackageSizes(manual);
    assert.equal(r.pass, false, 'symlinkEntries 非空不得 PASS');
    assert.equal(r.exitCode, 1);
    assert.ok(r.failures.some((f) => f.code === 'PACKAGE_CONTAINS_SYMLINKS'));
  });
});

test('M215 分包 root Windows 尾随空格/点与纯空白 name 拒绝；阈值边界保持精确', () => {
  assert.throws(() => parseSubpackages({ subpackages: [{ root: 'sub /inner' }] }), /尾随|非法|root/);
  assert.throws(() => parseSubpackages({ subpackages: [{ root: 'sub.' }] }), /尾随|非法|root/);
  assert.throws(() => parseSubpackages({ subpackages: [{ root: 'sub', name: '   ' }] }), /name/);

  // 默认阈值精确不变
  assert.deepEqual(DEFAULT_LIMITS, {
    mainBytes: 4194304,
    totalBytes: 31457280,
    independentSubpackageBytes: 4194304,
  });
});

test('M215 包体门返回字段标明证据层级：Web site 无 manifest 的 PASS 只是静态试算，绝不标真机/模拟器通过', () => {
  withTempDir('m215-web-trial-fields-', (dir) => {
    writeFile(path.join(dir, 'game.html'), '<!doctype html><title>t</title>');
    writeFile(path.join(dir, 'game.js'), 'x'.repeat(1024));
    const result = runPackageGate({ dir });
    assert.equal(result.pass, true);
    assert.equal(result.manifestInfo, null);
    assert.equal(result.artifactKind, 'web-site-trial-estimate');
    assert.match(result.evidenceLayer, /^L1-static/);
    assert.equal(result.realDeviceVerified, false);
    assert.equal(result.simulatorVerified, false);
    assert.ok(typeof result.attributionNote === 'string' && result.attributionNote.length > 10);

    const text = formatPackageGateReport(result);
    assert.match(text, /Web site|Web 产物|试算/);
    assert.match(text, /L1-static|非.*L3|不构成.*L3/);

    // 有 game.json manifest 时为 manifest 归属静态字节口径，但仍非 L3/L4
    writeFile(path.join(dir, 'game.json'), JSON.stringify({ subpackages: [] }));
    const withManifest = runPackageGate({ dir });
    assert.equal(withManifest.artifactKind, 'wx-manifest-attributed');
    assert.equal(withManifest.realDeviceVerified, false);
    assert.equal(withManifest.simulatorVerified, false);
    assert.match(withManifest.evidenceLayer, /^L1-static/);
  });
});

test('M215 run-matrix 输出带证据层级字段且 Web 试算开关如实标出（不写 reports/）', () => {
  withTempDir('m215-matrix-fields-', (dir) => {
    const gamesRoot = path.join(dir, 'games');
    const site = path.join(gamesRoot, 'switch-lab', 'site');
    writeFile(path.join(site, 'index.html'), '<!doctype html><title>lab</title>');
    writeFile(path.join(site, 'big.bin'), Buffer.alloc(4 * MiB + 1, 1));

    const outDir = path.join(dir, 'out');
    const res = spawnSync(process.execPath, [
      path.join(AUDIT_DIR, 'tools', 'wx-package-gate', 'run-matrix.mjs'),
      '--out', outDir,
    ], {
      cwd: AUDIT_DIR,
      encoding: 'utf8',
      env: { ...process.env, AUDIT_GAMES_ROOT: gamesRoot },
    });
    assert.equal(res.status, 0, res.stderr);
    const matrix = JSON.parse(fs.readFileSync(path.join(outDir, 'wx-package-matrix.json'), 'utf8'));
    assert.equal(matrix.realDeviceVerified, false);
    assert.match(matrix.evidenceLayer, /L1/);
    const lab = matrix.rows.find((r) => r.gameId === 'switch-lab');
    assert.equal(lab.status, 'measured');
    assert.equal(lab.pass, false, 'switch-lab 超 4MiB Web 试算如实 FAIL');
    assert.equal(lab.verdict, 'FAIL');
    assert.equal(lab.realDeviceVerified, false);
    assert.match(lab.evidenceLayer, /L1/);
    const md = fs.readFileSync(path.join(outDir, 'WX-PACKAGE-MATRIX-REPORT.md'), 'utf8');
    assert.match(md, /证据层级/);
  });
});

test('M215 解压炸弹与超大目录防护：ZIP 解压累计字节超上限立即 exit 2（不先吃满内存再 exit 1），大目录 gzip 试算安全跳过不 OOM', async () => {
  const { deflateRawSync } = await import('node:zlib');
  const chunks = []; const central = []; let offset = 0;
  // 20 个 32 MiB 全零 deflate（压缩后每个仅几十 KB），声明解压总和 640 MiB > 默认 512 MiB 防护上限
  for (let i = 0; i < 20; i += 1) {
    const name = Buffer.from(`b${i}.bin`);
    const raw = Buffer.alloc(32 * MiB, 0);
    const comp = deflateRawSync(raw);
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    chunks.push(lh, name, comp);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(8, 10); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += 30 + name.length + comp.length;
  }
  const cdBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(20, 8); eocd.writeUInt16LE(20, 10);
  eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);

  withTempDir('m215-bomb-', (dir) => {
    const zp = path.join(dir, 'bomb.zip');
    fs.writeFileSync(zp, Buffer.concat([...chunks, cdBuf, eocd]));
    const res = spawnSync(process.execPath, [CLI_PATH, '--zip', zp], { cwd: AUDIT_DIR, encoding: 'utf8', timeout: 20000 });
    assert.equal(res.status, 2, `解压累计 640MiB 超上限必须 exit 2：status=${res.status} signal=${res.signal}`);
    assert.match(res.stderr, /STRUCTURAL\/INPUT ERROR/);
    assert.match(res.stderr, /上限|解压字节|ZIP_TOTAL/);
  });

  // 超大稀疏目录（总未压缩字节 > gzip 试算安全上限）：尺寸硬门照常判，gzip 试算 performed=false 不分配 GB 级内存
  const { estimateGzipBytesForFiles } = await import('../../tools/wx-package-gate/package-gate.mjs');
  let readCalled = false;
  const gz = estimateGzipBytesForFiles([
    { path: 'huge1.bin', bytes: 600 * MiB, readBytes: () => { readCalled = true; return Buffer.alloc(1); } },
  ]);
  assert.equal(readCalled, false, '超上限文件不得被读取进内存做 gzip');
  assert.equal(gz.performed, false);
  assert.match(gz.note || '', /上限|skip|limit/i);
});
