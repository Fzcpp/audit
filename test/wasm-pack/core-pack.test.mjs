import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';

import {
  CORE_BUDGETS,
  CORE_BR_FILE_NAME,
  CORE_FILE_NAME,
  CORE_PACK_SCHEMA,
  CORE_PACKAGE_LIMIT_BYTES,
  normalizeCoreBudgets,
  packCoreBuffer,
  packCoreFile,
  validateCoreManifest,
} from '../../tools/wasm-pack/core-pack.mjs';
import { parseArgs } from '../../tools/wasm-pack/pack-wasm-br.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

// synthetic audit_core.wasm 夹具：合法 wasm 头 + 可压缩重复节（仅字节，
// 不声称导出面语义；导出面由 M110 校验器负责）。
function coreFixture(repeat = 64) {
  const head = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const body = Buffer.alloc(repeat * 16, 0x63);
  for (let i = 0; i < repeat; i += 1) body.writeUInt32LE(i * 11, i * 16);
  return Buffer.concat([head, body]);
}

function packToManifestDir(dir, { budgetOverrides, params } = {}) {
  const srcDir = path.join(dir, 'src');
  const outDir = path.join(dir, 'out');
  fs.mkdirSync(srcDir, { recursive: true });
  const inputPath = path.join(srcDir, CORE_FILE_NAME);
  const original = coreFixture(32);
  fs.writeFileSync(inputPath, original);
  const r = packCoreFile({
    inputPath, outDir, fs, path,
    budgetOverrides, params,
  });
  return { r, inputPath, outDir, original, manifest: r.manifest };
}

test('M105 packCoreBuffer: twin names, deterministic br, round-trip via memory', () => {
  const input = coreFixture();
  const a = packCoreBuffer(input);
  const b = packCoreBuffer(input);
  assert.equal(a.input, 'audit_core.wasm');
  assert.equal(a.output, 'audit_core.wasm.br');
  assert.equal(a.roundTrip, 'ok');
  assert.equal(a.budgetPass, true);
  assert.deepEqual(a.budgetExceeded, []);
  assert.deepEqual(a.compressed, b.compressed, '同输入同参数必须逐字节确定');
  assert.deepEqual(brotliDecompressSync(a.compressed), input);
  assert.equal(a.sha256.length, 64);
  assert.equal(a.compressedSha256.length, 64);
  assert.equal(a.originalBytes, input.length);
  assert.equal(a.compressedBytes, a.compressed.length);
  assert.deepEqual(a.budgets, { ...CORE_BUDGETS });
  assert.throws(() => packCoreBuffer(Buffer.from('not wasm........')), /magic/);
  assert.throws(() => packCoreBuffer('x'), /Buffer\/Uint8Array/);
});

test('M105 budgets: official wx caps, tighten-only, widening rejected fail-closed', () => {
  assert.equal(CORE_PACKAGE_LIMIT_BYTES, 4194304);
  assert.deepEqual({ ...CORE_BUDGETS }, {
    rawBytes: 4194304, brotliBytes: 4194304, singlePackageBytes: 4194304,
  });
  assert.deepEqual(normalizeCoreBudgets(), { ...CORE_BUDGETS });
  assert.deepEqual(normalizeCoreBudgets({ rawBytes: 1024 }), {
    rawBytes: 1024, brotliBytes: 4194304, singlePackageBytes: 4194304,
  });
  // 放宽（超过官方硬限）拒绝
  assert.throws(() => normalizeCoreBudgets({ rawBytes: 4194305 }), /超过官方硬限/);
  assert.throws(() => normalizeCoreBudgets({ brotliBytes: 99999999 }), /超过官方硬限/);
  assert.throws(() => normalizeCoreBudgets({ singlePackageBytes: 4194305 }), /超过官方硬限/);
  // 未知键 / 非正整数 / 非整数拒绝
  assert.throws(() => normalizeCoreBudgets({ bogus: 1 }), /未知预算字段/);
  assert.throws(() => normalizeCoreBudgets({ rawBytes: 0 }), /正整数/);
  assert.throws(() => normalizeCoreBudgets({ rawBytes: -5 }), /正整数/);
  assert.throws(() => normalizeCoreBudgets({ rawBytes: 1.5 }), /正整数/);
  assert.throws(() => normalizeCoreBudgets(null) && normalizeCoreBudgets('x'), /budgetOverrides/);
});

test('M105 packCoreBuffer budget-exceeded is recorded, never fakes pass', () => {
  const input = coreFixture(4); // 72 bytes raw
  const r = packCoreBuffer(input, {}, { rawBytes: 10, brotliBytes: 10, singlePackageBytes: 10 });
  assert.equal(r.budgetPass, false);
  assert.ok(r.budgetExceeded.length >= 1);
  assert.ok(r.budgetExceeded.some((b) => b.field === 'rawBytes'));
  // 即便预算失败，往返本身仍成立（字节正确性与预算门分离）
  assert.equal(r.roundTrip, 'ok');
  assert.deepEqual(brotliDecompressSync(r.compressed), input);
});

test('M105 packCoreFile end-to-end: br twin + deterministic manifest, second run identical', () => {
  withTempDir('m105-core-pack-', (dir) => {
    const { r, outDir, original } = packToManifestDir(dir, {});
    const { manifest } = r;
    assert.equal(manifest.schemaVersion, CORE_PACK_SCHEMA);
    assert.equal(manifest.schemaVersion, 'audit-wasm-core-pack/1');
    assert.equal(manifest.evidenceLevel, 'L1-static-bytes');
    assert.equal(manifest.core, 'audit_core.wasm');
    assert.equal(manifest.pass, true);
    assert.equal(manifest.budgetsPass, true);
    assert.equal(manifest.fileCount, 1);
    assert.equal(manifest.files.length, 1);
    assert.equal(manifest.failures.length, 0);
    const f = manifest.files[0];
    assert.equal(f.input, 'audit_core.wasm');
    assert.equal(f.output, 'audit_core.wasm.br');
    assert.equal(f.originalBytes, original.length);
    const brBytes = fs.readFileSync(path.join(outDir, CORE_BR_FILE_NAME));
    assert.equal(brBytes.length, f.compressedBytes);
    assert.deepEqual(brotliDecompressSync(brBytes), original);
    assert.deepEqual(manifest.totals.originalBytes, f.originalBytes);
    assert.deepEqual(manifest.budgets, { rawBytes: 4194304, brotliBytes: 4194304, singlePackageBytes: 4194304 });

    const m1text = fs.readFileSync(r.manifestAbs, 'utf8');
    // 第二次运行逐字节一致（确定性：清单 + .br）
    const firstBr = fs.readFileSync(path.join(outDir, CORE_BR_FILE_NAME));
    const r2 = packCoreFile({ inputPath: path.join(dir, 'src', CORE_FILE_NAME), outDir, fs, path });
    assert.equal(fs.readFileSync(r2.manifestAbs, 'utf8'), m1text);
    assert.deepEqual(fs.readFileSync(path.join(outDir, CORE_BR_FILE_NAME)), firstBr);
  });
});

test('M105 packCoreFile dry-run writes nothing; wrong filename / missing input fail-closed', () => {
  withTempDir('m105-core-guards-', (dir) => {
    const srcDir = path.join(dir, 'src');
    fs.mkdirSync(srcDir, { recursive: true });
    const good = path.join(srcDir, 'audit_core.wasm');
    fs.writeFileSync(good, coreFixture(8));
    const dryOut = path.join(dir, 'dry-out');
    const r = packCoreFile({ inputPath: good, outDir: dryOut, fs, path, dryRun: true });
    assert.equal(r.manifest.dryRun, true);
    assert.equal(r.manifest.pass, true);
    assert.equal(fs.existsSync(dryOut), false);
    assert.equal(r.packed.compressed.length > 0, true);

    const wrong = path.join(srcDir, 'other.wasm');
    fs.writeFileSync(wrong, coreFixture(8));
    assert.throws(() => packCoreFile({ inputPath: wrong, outDir: path.join(dir, 'o2'), fs, path }), /文件名必须为 audit_core\.wasm/);
    assert.throws(
      () => packCoreFile({ inputPath: path.join(srcDir, 'audit_core.wasm.missing'), outDir: path.join(dir, 'o3'), fs, path }),
      /不存在|文件名/,
    );
    // 目录输入拒绝
    assert.throws(() => packCoreFile({ inputPath: srcDir, outDir: path.join(dir, 'o4'), fs, path }), /文件名必须为|必须是文件/);
  });
});

test('M105 validateCoreManifest: honest manifest passes with true round-trip readback', () => {
  withTempDir('m105-validate-ok-', (dir) => {
    const { manifest, outDir, original } = packToManifestDir(dir, {});
    const res = validateCoreManifest(manifest, {
      readFile: (rel) => fs.readFileSync(path.join(outDir, ...rel.split('/'))),
      expectedBytes: original,
    });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.equal(res.roundTripVerified, true);
    assert.deepEqual(res.errors, []);
    // 不注入 readFile 时只做内部一致性：ok 但 roundTripVerified=false（不伪造往返）
    const res2 = validateCoreManifest(manifest);
    assert.equal(res2.ok, true, JSON.stringify(res2.errors));
    assert.equal(res2.roundTripVerified, false);
  });
});

test('M105 validateCoreManifest: tampered budgets / sha / sizes / unknown keys all fail-closed', () => {
  withTempDir('m105-validate-tamper-', (dir) => {
    const { manifest, outDir, original } = packToManifestDir(dir, {});
    const readFile = (rel) => fs.readFileSync(path.join(outDir, ...rel.split('/')));
    const clone = () => JSON.parse(JSON.stringify(manifest));

    // 预算改大（放宽）→ 与预期不一致即拒
    const m1 = clone(); m1.budgets.rawBytes = 99999999; m1.files[0].budgets.rawBytes = 99999999;
    const r1 = validateCoreManifest(m1, { readFile, expectedBytes: original });
    assert.equal(r1.ok, false);
    assert.ok(r1.errors.some((e) => e.code.includes('budget')));

    // 预算收紧声明与实际超限冲突：budgetPass=true 但复算超限
    const m2 = clone();
    m2.files[0].budgets = { rawBytes: 10, brotliBytes: 4194304, singlePackageBytes: 4194304 };
    m2.budgets = { ...m2.files[0].budgets };
    const r2 = validateCoreManifest(m2, { budgetOverrides: { rawBytes: 10 }, readFile, expectedBytes: original });
    assert.equal(r2.ok, false);
    assert.ok(r2.errors.some((e) => /budget/.test(e.code)));

    // sha 篡改
    const m3 = clone(); m3.files[0].sha256 = '0'.repeat(64);
    const r3 = validateCoreManifest(m3, { readFile, expectedBytes: original });
    assert.equal(r3.ok, false);
    assert.ok(r3.errors.length >= 1);

    // compressedSha256 篡改
    const m4 = clone(); m4.files[0].compressedSha256 = 'f'.repeat(64);
    const r4 = validateCoreManifest(m4, { readFile, expectedBytes: original });
    assert.equal(r4.ok, false);

    // 未知键注入
    const m5 = clone(); m5.files[0].evil = 1;
    const r5 = validateCoreManifest(m5, { readFile, expectedBytes: original });
    assert.equal(r5.ok, false);
    assert.ok(r5.errors.some((e) => e.code === 'entry-unknown-key'));

    // input/output 改名
    const m6 = clone(); m6.files[0].input = 'evil.wasm';
    assert.equal(validateCoreManifest(m6, { readFile }).ok, false);
    const m7 = clone(); m7.files[0].output = 'audit_core.wasm';
    assert.equal(validateCoreManifest(m7, { readFile }).ok, false);

    // schema/core 篡改
    const m8 = clone(); m8.schemaVersion = 'audit-wasm-pack/1';
    assert.equal(validateCoreManifest(m8, { readFile }).ok, false);
    const m9 = clone(); m9.core = 'other.wasm';
    assert.equal(validateCoreManifest(m9, { readFile }).ok, false);

    // roundTrip 非 ok
    const m10 = clone(); m10.files[0].roundTrip = 'length-mismatch';
    assert.equal(validateCoreManifest(m10, { readFile }).ok, false);

    // 非对象清单不抛错穿透
    assert.equal(validateCoreManifest(null).ok, false);
    assert.equal(validateCoreManifest('x').ok, false);
    assert.equal(validateCoreManifest([]).ok, false);
  });
});

test('M105 validateCoreManifest: corrupt/missing .br readback fails, never fakes round-trip', () => {
  withTempDir('m105-validate-br-', (dir) => {
    const { manifest, outDir } = packToManifestDir(dir, {});
    const brPath = path.join(outDir, CORE_BR_FILE_NAME);
    const goodBr = fs.readFileSync(brPath);

    // 截断 .br
    fs.writeFileSync(brPath, goodBr.subarray(0, Math.max(1, goodBr.length - 4)));
    const r1 = validateCoreManifest(manifest, { readFile: (rel) => fs.readFileSync(path.join(outDir, ...rel.split('/'))) });
    assert.equal(r1.ok, false);

    // 篡改 .br 字节
    const tampered = Buffer.from(goodBr);
    tampered[tampered.length - 2] ^= 0xff;
    fs.writeFileSync(brPath, tampered);
    const r2 = validateCoreManifest(manifest, { readFile: (rel) => fs.readFileSync(path.join(outDir, ...rel.split('/'))) });
    assert.equal(r2.ok, false);

    // readFile 抛错（文件缺失）
    const r3 = validateCoreManifest(manifest, { readFile: () => { throw new Error('ENOENT'); } });
    assert.equal(r3.ok, false);
    assert.ok(r3.errors.some((e) => e.code === 'br-read-failed'));
  });
});

test('M105 CLI parseArgs: --core/--validate/budgets wiring + mode exclusivity fail-closed', () => {
  const o = parseArgs(['--core', '--in', 'audit_core.wasm', '--budget-raw', '1024', '--dry-run']);
  assert.equal(o.core, true);
  assert.deepEqual(o.budgets, { rawBytes: 1024 });
  assert.equal(o.dryRun, true);
  const v = parseArgs(['--core', '--validate', '--manifest', 'm.json']);
  assert.equal(v.core, true);
  assert.equal(v.validate, true);
  assert.throws(() => parseArgs(['--validate', '--manifest', 'm.json']), /--core/);
  assert.throws(() => parseArgs(['--budget-raw', '1024', '--in', 'x.wasm']), /仅支持与 --core/);
  assert.throws(() => parseArgs(['--core', '--validate', '--dry-run', '--manifest', 'm.json']), /不可同时/);
  assert.throws(() => parseArgs(['--core', '--budget-raw', 'abc', '--in', 'x.wasm']), /正整数/);
  assert.throws(() => parseArgs(['--core', '--core', '--in', 'x.wasm']), /重复指定/);
  // 通用路径不受影响
  const g = parseArgs(['--in', 'a.wasm', '--quality', '5']);
  assert.equal(g.core, false);
  assert.equal(g.validate, false);
});
