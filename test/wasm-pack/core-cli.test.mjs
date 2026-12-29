import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'wasm-pack', 'pack-wasm-br.mjs');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

function coreFixture(repeat = 32) {
  const head = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const body = Buffer.alloc(repeat * 16, 0x64);
  for (let i = 0; i < repeat; i += 1) body.writeUInt32LE(i * 13, i * 16);
  return Buffer.concat([head, body]);
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60000,
  });
}

test('M105 CLI --core pack: exit 0, br twin, deterministic manifest with budgets+sha fields', () => {
  withTempDir('m105-cli-core-', (dir) => {
    const wasmPath = path.join(dir, 'audit_core.wasm');
    const original = coreFixture();
    fs.writeFileSync(wasmPath, original);
    const outDir = path.join(dir, 'packed');
    const r = runCli(['--core', '--in', wasmPath, '--out', outDir]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[wasm-pack-core\]/);
    assert.match(r.stdout, /audit_core\.wasm -> audit_core\.wasm\.br/);

    const compressed = fs.readFileSync(path.join(outDir, 'audit_core.wasm.br'));
    assert.deepEqual(brotliDecompressSync(compressed), original);

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'wasm-core-pack.manifest.json'), 'utf8'));
    assert.equal(manifest.schemaVersion, 'audit-wasm-core-pack/1');
    assert.equal(manifest.core, 'audit_core.wasm');
    assert.equal(manifest.pass, true);
    assert.equal(manifest.budgetsPass, true);
    assert.deepEqual(manifest.budgets, { rawBytes: 4194304, brotliBytes: 4194304, singlePackageBytes: 4194304 });
    assert.equal(manifest.files[0].originalBytes, original.length);
    assert.equal(manifest.files[0].compressedBytes, compressed.length);
    assert.match(manifest.files[0].sha256, /^[0-9a-f]{64}$/);
    assert.match(manifest.files[0].compressedSha256, /^[0-9a-f]{64}$/);
    assert.equal(manifest.files[0].roundTrip, 'ok');

    // 再次打包逐字节确定
    const m1 = fs.readFileSync(path.join(outDir, 'wasm-core-pack.manifest.json'), 'utf8');
    const r2 = runCli(['--core', '--in', wasmPath, '--out', outDir]);
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(fs.readFileSync(path.join(outDir, 'wasm-core-pack.manifest.json'), 'utf8'), m1);
  });
});

test('M105 CLI --core --validate: exit 0 honest; tampered manifest exit 1; missing manifest exit 2', () => {
  withTempDir('m105-cli-validate-', (dir) => {
    const wasmPath = path.join(dir, 'audit_core.wasm');
    fs.writeFileSync(wasmPath, coreFixture(16));
    const outDir = path.join(dir, 'packed');
    const pack = runCli(['--core', '--in', wasmPath, '--out', outDir]);
    assert.equal(pack.status, 0, pack.stderr);
    const manifestPath = path.join(outDir, 'wasm-core-pack.manifest.json');

    const ok = runCli(['--core', '--validate', '--manifest', manifestPath, '--in', wasmPath]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /ok=true/);
    assert.match(ok.stdout, /roundTripVerified=true/);

    // 篡改预算值 → exit 1（fail-closed，不冒充 pass）
    const tamperedPath = path.join(outDir, 'tampered.json');
    const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    m.budgets.brotliBytes = 99999999;
    m.files[0].budgets.brotliBytes = 99999999;
    fs.writeFileSync(tamperedPath, JSON.stringify(m, null, 2));
    const bad = runCli(['--core', '--validate', '--manifest', tamperedPath, '--in', wasmPath]);
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /ok=false/);

    // 缺失清单 → exit 2
    const missing = runCli(['--core', '--validate', '--manifest', path.join(outDir, 'nope.json')]);
    assert.equal(missing.status, 2);
  });
});

test('M105 CLI P2-1/P2-3: manifest == input exit 2 and source preserved; REPORTS case-variant out exit 2 (win32)', () => {
  withTempDir('m105-cli-p2-guards-', (dir) => {
    const wasmPath = path.join(dir, 'audit_core.wasm');
    const original = coreFixture(8);
    fs.writeFileSync(wasmPath, original);
    const outDir = path.join(dir, 'packed');

    // --manifest 指向输入本身 → exit 2，源 wasm 逐字节保留（不被清单 JSON 覆盖）
    const r1 = runCli(['--core', '--in', wasmPath, '--out', outDir, '--manifest', wasmPath]);
    assert.equal(r1.status, 2, `stdout=${r1.stdout} stderr=${r1.stderr}`);
    assert.deepEqual(fs.readFileSync(wasmPath), original);

    // win32：--out 指向 audit/reports 的大小写变体（REPORTS）→ exit 2 拒写
    if (process.platform === 'win32') {
      const reportsCaseOut = path.join(AUDIT_DIR, 'REPORTS', 'm105-p2-probe');
      const r2 = runCli(['--core', '--in', wasmPath, '--out', reportsCaseOut]);
      assert.equal(r2.status, 2, `stdout=${r2.stdout} stderr=${r2.stderr}`);
      assert.match(r2.stderr, /reports/);
      const m2 = runCli(['--core', '--in', wasmPath, '--out', outDir, '--manifest', path.join(AUDIT_DIR, 'Reports', 'm105-p2-probe.json')]);
      assert.equal(m2.status, 2, `stdout=${m2.stdout} stderr=${m2.stderr}`);
      assert.deepEqual(fs.readFileSync(wasmPath), original);
    }
  });
});

test('M105 CLI --core guards: wrong name / budget widening / reports-out all exit 2; tight budget exceeded is exit 1 after pack', () => {
  withTempDir('m105-cli-guards-', (dir) => {
    const outDir = path.join(dir, 'packed');

    // 错误文件名
    const wrong = path.join(dir, 'kernel.wasm');
    fs.writeFileSync(wrong, coreFixture(4));
    const r1 = runCli(['--core', '--in', wrong, '--out', outDir]);
    assert.equal(r1.status, 2);
    assert.equal(fs.existsSync(path.join(outDir, 'kernel.wasm.br')), false);

    // 预算放宽超过官方硬限 → exit 2（结构错误）
    const good = path.join(dir, 'audit_core.wasm');
    fs.writeFileSync(good, coreFixture(4));
    const r2 = runCli(['--core', '--in', good, '--out', outDir, '--budget-raw', '4194305']);
    assert.equal(r2.status, 2);

    // 收紧预算到极小（合法收紧）→ 打包成功但预算超限 → exit 1 且清单如实登记
    const tinyOut = path.join(dir, 'tiny');
    const r3 = runCli(['--core', '--in', good, '--out', tinyOut, '--budget-raw', '10']);
    assert.equal(r3.status, 1, r3.stdout + r3.stderr);
    const m3 = JSON.parse(fs.readFileSync(path.join(tinyOut, 'wasm-core-pack.manifest.json'), 'utf8'));
    assert.equal(m3.pass, false);
    assert.equal(m3.files[0].budgetPass, false);
    assert.ok(m3.files[0].budgetExceeded.length >= 1);
    assert.equal(m3.files[0].budgets.rawBytes, 10);

    // --validate 未给 --manifest → exit 2
    const r4 = runCli(['--core', '--validate']);
    assert.equal(r4.status, 2);

    // 通用模式不受 --core 影响（回归）
    const genOut = path.join(dir, 'gen');
    const r5 = runCli(['--in', wrong, '--out', genOut]);
    assert.equal(r5.status, 0, r5.stderr);
    assert.equal(fs.existsSync(path.join(genOut, 'kernel.wasm.br')), true);
  });
});
