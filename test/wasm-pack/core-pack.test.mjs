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
import { isReportsPathForTest, parseArgs } from '../../tools/wasm-pack/pack-wasm-br.mjs';
import { sha256Hex } from '../../tools/wasm-pack/wasm-pack.mjs';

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

test('M105 P2-1 packCoreFile: manifest == input wasm path rejected before read/write, source preserved', () => {
  withTempDir('m105-p21-manifest-input-', (dir) => {
    const srcDir = path.join(dir, 'src');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(srcDir, { recursive: true });
    const inputPath = path.join(srcDir, CORE_FILE_NAME);
    const original = coreFixture(16);
    fs.writeFileSync(inputPath, original);
    const before = fs.readFileSync(inputPath);

    // manifest 指向输入本身 → 在读入/写出前拒绝（源文件不得被清单 JSON 覆盖）
    assert.throws(
      () => packCoreFile({ inputPath, outDir, manifestPath: inputPath, fs, path }),
      /清单路径不得覆盖输入/,
    );
    assert.deepEqual(fs.readFileSync(inputPath), before, '源 wasm 字节必须原样保留');
    assert.deepEqual(fs.readFileSync(inputPath), original);

    // 大小写变体（NTFS 大小写不敏感）：AUDIT_CORE.WASM 指向同一文件亦拒
    if (process.platform === 'win32') {
      const upper = path.join(srcDir, 'AUDIT_CORE.WASM');
      assert.throws(
        () => packCoreFile({ inputPath, outDir, manifestPath: upper, fs, path }),
        /清单路径不得覆盖输入/,
      );
      assert.deepEqual(fs.readFileSync(inputPath), before);
    }

    // manifest 指向 .br 输出路径 → 同样拒绝（outFile == manifest）
    assert.throws(
      () => packCoreFile({
        inputPath, outDir,
        manifestPath: path.join(outDir, CORE_BR_FILE_NAME),
        fs, path,
      }),
      /输出路径不得覆盖输入或清单文件/,
    );
    assert.deepEqual(fs.readFileSync(inputPath), before);
  });
});

test('M105 P2-2 validateCoreManifest: budgetsPass/pass/failures recomputed; exact top keys; totals/params required', () => {
  withTempDir('m105-p22-validate-top-', (dir) => {
    const { manifest, outDir, original } = packToManifestDir(dir, {});
    const readFile = (rel) => fs.readFileSync(path.join(outDir, ...rel.split('/')));
    const clone = () => JSON.parse(JSON.stringify(manifest));
    const opts = { readFile, expectedBytes: original };

    // 诚实清单仍通过（新复核不误伤）
    assert.equal(validateCoreManifest(clone(), opts).ok, true, JSON.stringify(validateCoreManifest(clone(), opts).errors));

    // budgetsPass=false（自报翻转）→ 与条目 budgetPass/复算结论不一致即拒
    const b1 = clone(); b1.budgetsPass = false;
    const r1 = validateCoreManifest(b1, opts);
    assert.equal(r1.ok, false);
    assert.ok(r1.errors.some((e) => e.code === 'budgets-pass-mismatch'), JSON.stringify(r1.errors));

    // pass=false 自报翻转（预算实际通过）→ pass-mismatch
    const b2 = clone(); b2.pass = false;
    const r2 = validateCoreManifest(b2, opts);
    assert.equal(r2.ok, false);
    assert.ok(r2.errors.some((e) => e.code === 'pass-mismatch'), JSON.stringify(r2.errors));

    // pass/budgetsPass 非布尔自报（truthy 冒充）→ 同样不一致即拒
    const b2b = clone(); b2b.budgetsPass = 1; b2b.pass = 'yes';
    assert.equal(validateCoreManifest(b2b, opts).ok, false);

    // failures 注入假条目（预算通过时应为空数组）→ failures-mismatch
    const b3 = clone(); b3.failures = [{ input: 'audit_core.wasm', output: 'audit_core.wasm.br', code: 'fake', message: 'x' }];
    const r3 = validateCoreManifest(b3, opts);
    assert.equal(r3.ok, false);
    assert.ok(r3.errors.some((e) => e.code === 'failures-mismatch'), JSON.stringify(r3.errors));

    // 未知顶层键 → top-level-unknown-key
    const b4 = clone(); b4.evil = 1;
    const r4 = validateCoreManifest(b4, opts);
    assert.equal(r4.ok, false);
    assert.ok(r4.errors.some((e) => e.code === 'top-level-unknown-key'), JSON.stringify(r4.errors));

    // 删除 totals → top-level-missing-key（键集精确要求 totals/params 必存）
    const b5 = clone(); delete b5.totals;
    const r5 = validateCoreManifest(b5, opts);
    assert.equal(r5.ok, false);
    assert.ok(r5.errors.some((e) => e.code === 'top-level-missing-key' && /totals/.test(e.message)), JSON.stringify(r5.errors));

    // 删除 params → top-level-missing-key
    const b6 = clone(); delete b6.params;
    const r6 = validateCoreManifest(b6, opts);
    assert.equal(r6.ok, false);
    assert.ok(r6.errors.some((e) => e.code === 'top-level-missing-key' && /params/.test(e.message)), JSON.stringify(r6.errors));

    // dryRun 声明翻转：dryRun 只是打包声明（校验器无外部真值可对），不单独翻红
    // —— 但与 budgetsPass/failures 等派生字段联动翻转时仍由对应复核拦截（见上）。
    const b7 = clone(); b7.dryRun = true;
    const r7 = validateCoreManifest(b7, opts);
    assert.equal(r7.ok, true, JSON.stringify(r7.errors));

    // 超限诚实清单：pass=false/budgetsPass=false/failures 恰含 budget-exceeded 条目时通过复核
    const tiny = packCoreBuffer(coreFixture(4), {}, { rawBytes: 10, brotliBytes: 4194304, singlePackageBytes: 4194304 });
    const tinyManifest = JSON.parse(JSON.stringify({
      schemaVersion: CORE_PACK_SCHEMA,
      evidenceLevel: 'L1-static-bytes',
      pass: false,
      dryRun: false,
      core: CORE_FILE_NAME,
      budgets: tiny.budgets,
      budgetsPass: false,
      params: tiny.brotli,
      totals: {
        originalBytes: tiny.originalBytes, compressedBytes: tiny.compressedBytes,
        savedBytes: tiny.savedBytes, ratio: tiny.ratio, savedPercent: tiny.savedPercent,
      },
      fileCount: 1,
      files: [({
        input: tiny.input, output: tiny.output, originalBytes: tiny.originalBytes,
        compressedBytes: tiny.compressedBytes, savedBytes: tiny.savedBytes,
        ratio: tiny.ratio, savedPercent: tiny.savedPercent,
        sha256: tiny.sha256, compressedSha256: tiny.compressedSha256,
        brotli: tiny.brotli, roundTrip: tiny.roundTrip, budgets: tiny.budgets,
        budgetPass: tiny.budgetPass, budgetExceeded: tiny.budgetExceeded,
      })],
      failures: tiny.budgetExceeded.map((b) => ({
        input: tiny.input, output: tiny.output, code: 'budget-exceeded',
        message: `预算超限 ${b.field}: ${b.actual} B > ${b.limit} B`,
      })),
    }));
    const rTiny = validateCoreManifest(tinyManifest, { budgetOverrides: { rawBytes: 10 } });
    assert.equal(rTiny.ok, true, JSON.stringify(rTiny.errors));

    // 超限清单把 pass/budgetsPass 伪造成 true → 复核拦下（自报不得盖过复算）
    const b8 = JSON.parse(JSON.stringify(tinyManifest));
    b8.pass = true; b8.budgetsPass = true; b8.failures = [];
    const r8 = validateCoreManifest(b8, { budgetOverrides: { rawBytes: 10 } });
    assert.equal(r8.ok, false, JSON.stringify(r8.errors));
    assert.ok(r8.errors.some((e) => ['pass-mismatch', 'budgets-pass-mismatch', 'failures-mismatch'].includes(e.code)));
  });
});

test('M105 P2-R2-1 validateCoreManifest: budgetExceeded contents recomputed; consistently tampered exceeded+failures fail-closed', () => {
  withTempDir('m105-p2r21-exceeded-', (dir) => {
    // 诚实超限清单：rawBytes 预算收紧到 10 B（其余预算维持官方上限）
    const { manifest: honest, outDir, original } = packToManifestDir(dir, { budgetOverrides: { rawBytes: 10 } });
    assert.equal(honest.pass, false, JSON.stringify(honest));
    assert.equal(honest.budgetsPass, false);
    assert.equal(honest.files[0].budgetPass, false);
    assert.ok(honest.files[0].budgetExceeded.length >= 1);
    assert.ok(honest.failures.length >= 1);
    const readFile = (rel) => fs.readFileSync(path.join(outDir, ...rel.split('/')));
    const opts = { budgetOverrides: { rawBytes: 10 }, readFile, expectedBytes: original };
    const clone = () => JSON.parse(JSON.stringify(honest));

    // 诚实清单（超限如实登记）仍通过真往返复核（新复算不误伤）
    const rOk = validateCoreManifest(clone(), opts);
    assert.equal(rOk.ok, true, JSON.stringify(rOk.errors));

    // 一致篡改：budgetExceeded[0].actual/limit 改值并同步改 failures[0].message
    // ——旧校验只做自洽比对会放行，现在由尺寸+预算复算深比对拦下
    const t1 = clone();
    t1.files[0].budgetExceeded[0].actual = 999999;
    t1.files[0].budgetExceeded[0].limit = 12345;
    const b1 = t1.files[0].budgetExceeded[0];
    t1.failures[0].message = `预算超限 ${b1.field}: ${b1.actual} B > ${b1.limit} B`;
    const r1 = validateCoreManifest(t1, opts);
    assert.equal(r1.ok, false, JSON.stringify(r1.errors));
    assert.ok(r1.errors.some((e) => e.code === 'budget-exceeded-mismatch'), JSON.stringify(r1.errors));

    // 字段互换：三项预算一致收紧到 5 B，但声明列表漏掉 rawBytes 项、
    // 只留 brotliBytes/singlePackageBytes 且 failures 由其派生自洽 —— 仍须被复算拦下
    const t2 = clone();
    const f2 = t2.files[0];
    f2.budgets = { rawBytes: 5, brotliBytes: 5, singlePackageBytes: 5 };
    t2.budgets = { ...f2.budgets };
    f2.budgetExceeded = [
      { field: 'brotliBytes', actual: f2.compressedBytes, limit: 5 },
      { field: 'singlePackageBytes', actual: f2.compressedBytes, limit: 5 },
    ];
    t2.failures = f2.budgetExceeded.map((b) => ({
      input: f2.input, output: f2.output, code: 'budget-exceeded',
      message: `预算超限 ${b.field}: ${b.actual} B > ${b.limit} B`,
    }));
    const r2 = validateCoreManifest(t2, {
      budgetOverrides: { rawBytes: 5, brotliBytes: 5, singlePackageBytes: 5 },
      readFile, expectedBytes: original,
    });
    assert.equal(r2.ok, false, JSON.stringify(r2.errors));
    assert.ok(r2.errors.some((e) => e.code === 'budget-exceeded-mismatch'), JSON.stringify(r2.errors));

    // exceeded 项多余键（形状不恰为 field/actual/limit 三键）→ 深比对拒绝
    const t3 = clone();
    t3.files[0].budgetExceeded[0].extra = 1;
    const r3 = validateCoreManifest(t3, opts);
    assert.equal(r3.ok, false, JSON.stringify(r3.errors));
    assert.ok(r3.errors.some((e) => e.code === 'budget-exceeded-mismatch'), JSON.stringify(r3.errors));

    // exceeded 项重复（项数与复算不一致）且 failures 同步自洽 → 仍拒绝
    const t4 = clone();
    t4.files[0].budgetExceeded.push({ ...t4.files[0].budgetExceeded[0] });
    t4.failures.push({ ...t4.failures[0] });
    const r4 = validateCoreManifest(t4, opts);
    assert.equal(r4.ok, false, JSON.stringify(r4.errors));
    assert.ok(r4.errors.some((e) => e.code === 'budget-exceeded-mismatch'), JSON.stringify(r4.errors));
  });
});

test('M105 P2-3 reports/ guard: win32 case-variant (REPORTS) rejected; non-reports allowed', () => {
  // 直接以临时 audit 根注入校验 reports 判定（函数以 isUnderDir 实现，
  // win32 下大小写折叠；非 win32 平台大小写敏感，此用例在 win32 上有牙）
  const fakeAudit = path.join('C:', 'fake-audit-root');
  const reportsDir = path.join(fakeAudit, 'reports');
  assert.equal(isReportsPathForTest(reportsDir, fakeAudit), true);
  assert.equal(isReportsPathForTest(path.join(reportsDir, 'evil.json'), fakeAudit), true);
  assert.equal(isReportsPathForTest(path.join(fakeAudit, 'out', 'x.json'), fakeAudit), false);
  if (process.platform === 'win32') {
    assert.equal(
      isReportsPathForTest(path.join(fakeAudit, 'REPORTS', 'evil.json'), fakeAudit),
      true,
      'REPORTS 大小写变体在 win32 (NTFS) 上必须同判为 reports/ 内',
    );
    assert.equal(
      isReportsPathForTest(path.join(fakeAudit, 'Reports', 'nested', 'evil.json'), fakeAudit),
      true,
    );
  }
});

test('M105 P2-4 sha helpers consolidated: sha256Of removed, single sha256Hex source', async () => {
  const corePack = await import('../../tools/wasm-pack/core-pack.mjs');
  const cliPack = await import('../../tools/wasm-pack/pack-wasm-br.mjs');
  assert.equal(corePack.sha256Of, undefined, 'core-pack 不再导出重复的 sha256Of');
  assert.equal(cliPack.sha256Of, undefined, 'pack-wasm-br 不再转发 sha256Of');
  // 唯一 sha 来源仍正确
  assert.equal(sha256Hex(Buffer.from('abc')), sha256Hex(Buffer.from('abc')));
  assert.match(sha256Hex(Buffer.from('abc')), /^[0-9a-f]{64}$/);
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
