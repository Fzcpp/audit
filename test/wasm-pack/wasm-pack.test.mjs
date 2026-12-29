import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';

import {
  brRelativePath,
  isWasmBytes,
  packWasmBuffer,
  sha256Hex,
  summarizeBytes,
  verifyRoundTrip,
} from '../../tools/wasm-pack/wasm-pack.mjs';
import { packInputs, parseArgs } from '../../tools/wasm-pack/pack-wasm-br.mjs';

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

// 最小合法 wasm 头 + 可压缩的重复节（仅字节夹具，不声称可实例化语义）。
function wasmFixture(repeat = 64) {
  const head = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const body = Buffer.alloc(repeat * 16, 0x61);
  for (let i = 0; i < repeat; i += 1) body.writeUInt32LE(i, i * 16);
  return Buffer.concat([head, body]);
}

test('M73 packWasmBuffer: brotli round-trip restores bytes, deterministic output', () => {
  const input = wasmFixture();
  const a = packWasmBuffer(input);
  const b = packWasmBuffer(input);
  assert.ok(a.compressed.length > 0);
  assert.deepEqual(a.compressed, b.compressed, '同输入同参数必须逐字节确定');
  assert.deepEqual(brotliDecompressSync(a.compressed), input);
  assert.deepEqual(verifyRoundTrip(input, a.compressed), { ok: true, code: 'ok', decompressedBytes: input.length });
  assert.equal(a.params.quality, 11);
  assert.equal(a.params.lgwin, 22);
});

test('M73 packWasmBuffer rejects non-wasm and bad params fail-closed', () => {
  assert.equal(isWasmBytes(wasmFixture()), true);
  assert.equal(isWasmBytes(Buffer.from('nope')), false);
  assert.equal(isWasmBytes(Buffer.from([0x00, 0x61])), false);
  assert.throws(() => packWasmBuffer(Buffer.from('hello world')), /\\0asm magic/);
  assert.throws(() => packWasmBuffer('wasm?'), /Buffer\/Uint8Array/);
  assert.throws(() => packWasmBuffer(wasmFixture(), { quality: 12 }), /quality/);
  assert.throws(() => packWasmBuffer(wasmFixture(), { quality: 1.5 }), /quality/);
  assert.throws(() => packWasmBuffer(wasmFixture(), { lgwin: 9 }), /lgwin/);
  assert.throws(() => packWasmBuffer(wasmFixture(), { mode: 7 }), /mode/);
});

test('M73 verifyRoundTrip reports corrupt/truncated compressed input, never fakes ok', () => {
  const input = wasmFixture(8);
  const { compressed } = packWasmBuffer(input);
  const truncated = compressed.subarray(0, compressed.length - 4);
  const r1 = verifyRoundTrip(input, truncated);
  assert.equal(r1.ok, false);

  const tampered = Buffer.from(compressed);
  tampered[tampered.length - 3] ^= 0xff;
  const r2 = verifyRoundTrip(input, tampered);
  assert.equal(r2.ok, false);

  // 另一块合法 wasm 的压缩流解压长度不同 → length-mismatch
  const other = packWasmBuffer(wasmFixture(2)).compressed;
  const r3 = verifyRoundTrip(input, other);
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'length-mismatch');

  assert.throws(() => verifyRoundTrip('x', compressed), /Buffer/);
});

test('M73 summarizeBytes + sha256Hex arithmetic', () => {
  assert.deepEqual(summarizeBytes(1000, 250), {
    originalBytes: 1000, compressedBytes: 250, savedBytes: 750, ratio: 0.25, savedPercent: 75,
  });
  assert.deepEqual(summarizeBytes(0, 0), {
    originalBytes: 0, compressedBytes: 0, savedBytes: 0, ratio: 0, savedPercent: 100,
  });
  assert.throws(() => summarizeBytes(-1, 0), /非负整数/);
  assert.equal(
    sha256Hex(Buffer.from('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('M73 brRelativePath derives .wasm.br and rejects unsafe paths', () => {
  assert.equal(brRelativePath('audit_layout_kernel.wasm'), 'audit_layout_kernel.wasm.br');
  assert.equal(brRelativePath('sub/audit_font_shaper.wasm'), 'sub/audit_font_shaper.wasm.br');
  assert.throws(() => brRelativePath('../evil.wasm'), /段/);
  assert.throws(() => brRelativePath('/abs/evil.wasm'), /绝对路径/);
  assert.throws(() => brRelativePath('a\\b.wasm'), /反斜杠/);
  assert.throws(() => brRelativePath('notwasm.bin'), /\.wasm\.br/);
  assert.throws(() => brRelativePath(''), /非空字符串/);
});

test('M73 packInputs end-to-end: files written, manifest totals + determinism, dry-run writes nothing', () => {
  withTempDir('m73-pack-', (dir) => {
    const srcDir = path.join(dir, 'src');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(path.join(srcDir, 'sub'), { recursive: true });
    const f1 = path.join(srcDir, 'alpha.wasm');
    const f2 = path.join(srcDir, 'sub', 'beta.wasm');
    fs.writeFileSync(f1, wasmFixture(16));
    fs.writeFileSync(f2, wasmFixture(4));

    const r1 = packInputs({ inputPaths: [srcDir], outDir });
    assert.equal(r1.manifest.pass, true);
    assert.equal(r1.manifest.schemaVersion, 'audit-wasm-pack/1');
    assert.equal(r1.manifest.evidenceLevel, 'L1-static-bytes');
    assert.equal(r1.manifest.fileCount, 2);
    assert.equal(r1.manifest.failures.length, 0);

    const names = r1.manifest.files.map((f) => f.output);
    assert.deepEqual(names, [...names].sort(), 'files 按 output 排序，清单确定性');
    for (const f of r1.manifest.files) {
      const brAbs = path.join(outDir, ...f.output.split('/'));
      const compressed = fs.readFileSync(brAbs);
      assert.equal(compressed.length, f.compressedBytes);
      assert.equal(sha256Hex(compressed), f.compressedSha256);
      assert.deepEqual(brotliDecompressSync(compressed), fs.readFileSync(path.join(srcDir, ...f.input.split('/'))));
      assert.match(f.sha256, /^[0-9a-f]{64}$/);
      assert.ok(f.compressedBytes < f.originalBytes, '重复夹具应可压缩');
    }
    const m1text = fs.readFileSync(r1.manifestAbs, 'utf8');

    // 第二次运行：清单与 .br 逐字节一致（确定性）
    const r2 = packInputs({ inputPaths: [srcDir], outDir });
    assert.equal(fs.readFileSync(r2.manifestAbs, 'utf8'), m1text);

    // dry-run：不写新目录
    const dryOut = path.join(dir, 'dry-out');
    const r3 = packInputs({ inputPaths: [srcDir], outDir: dryOut, dryRun: true });
    assert.equal(r3.manifest.pass, true);
    assert.equal(r3.manifest.dryRun, true);
    assert.equal(fs.existsSync(dryOut), false);
  });
});

test('M73 packInputs guards: reports/ output, missing input, duplicate output, non-wasm dir', () => {
  withTempDir('m73-guard-', (dir) => {
    const src = path.join(dir, 'a.wasm');
    fs.writeFileSync(src, wasmFixture(2));
    const out = path.join(dir, 'out');

    // reports/ 守卫绑定仓根 reports/：用仓内路径（相对本测试文件上两级）触发。
    const repoReports = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'reports', 'wasm-pack-probe');
    assert.throws(
      () => packInputs({ inputPaths: [src], outDir: repoReports }),
      /reports/,
    );
    assert.throws(
      () => packInputs({ inputPaths: [path.join(dir, 'nope.wasm')], outDir: out }),
      /不存在/,
    );
    assert.throws(() => packInputs({ inputPaths: [], outDir: out }), /--in/);

    // 两个不同目录各有一个同名 wasm → 派生同一输出，拒绝覆盖
    const d1 = path.join(dir, 'd1');
    const d2 = path.join(dir, 'd2');
    fs.mkdirSync(d1); fs.mkdirSync(d2);
    fs.writeFileSync(path.join(d1, 'same.wasm'), wasmFixture(1));
    fs.writeFileSync(path.join(d2, 'same.wasm'), wasmFixture(1));
    assert.throws(() => packInputs({ inputPaths: [d1, d2], outDir: out }), /同一输出路径/);

    // 非 wasm 文件夹里放普通文本，目录模式收集不到 .wasm → fail-closed
    const emptyDir = path.join(dir, 'empty');
    fs.mkdirSync(emptyDir);
    fs.writeFileSync(path.join(emptyDir, 'readme.txt'), 'hi');
    assert.throws(() => packInputs({ inputPaths: [emptyDir], outDir: out }), /未收集到/);
  });
});

test('M73 parseArgs: repeated --in accumulates, duplicates/unknown fail-closed', () => {
  const o = parseArgs(['--in', 'a.wasm', '--in=b.wasm', '--quality', '5', '--dry-run']);
  assert.deepEqual(o.inputs, ['a.wasm', 'b.wasm']);
  assert.equal(o.quality, 5);
  assert.equal(o.dryRun, true);
  assert.throws(() => parseArgs(['--out', 'x', '--out', 'y']), /重复指定/);
  assert.throws(() => parseArgs(['--bogus']), /未知或不支持/);
  assert.throws(() => parseArgs(['--quality']), /缺少有效取值/);
  assert.throws(() => parseArgs(['--mode', 'turbo']), /generic\|text\|font/);
  assert.throws(() => parseArgs(['--quality=abc']), /必须是整数/);
});

test('M105 P2-R2-2 packInputs: manifest == input wasm rejected before write, source preserved (single-file + dir + win32 case)', () => {
  withTempDir('m105-p2r22-packinputs-', (dir) => {
    const srcDir = path.join(dir, 'src');
    const outDir = path.join(dir, 'out');
    fs.mkdirSync(srcDir, { recursive: true });
    const wasmPath = path.join(srcDir, 'kernel.wasm');
    const original = wasmFixture(8);
    fs.writeFileSync(wasmPath, original);

    // 单文件输入 + manifest 指向输入本身 → 写盘前拒绝，源字节与 .br 均不被动
    assert.throws(
      () => packInputs({ inputPaths: [wasmPath], outDir, manifestPath: wasmPath }),
      /清单路径不得覆盖输入/,
    );
    assert.deepEqual(fs.readFileSync(wasmPath), original, '源 wasm 字节必须原样保留');
    assert.equal(fs.existsSync(path.join(outDir, 'kernel.wasm.br')), false, '拒绝时不得先写 .br');

    // 目录输入：manifest 指向目录内收集到的某个 wasm 文件 → 同样拒绝
    assert.throws(
      () => packInputs({ inputPaths: [srcDir], outDir, manifestPath: wasmPath }),
      /清单路径不得覆盖输入/,
    );
    assert.deepEqual(fs.readFileSync(wasmPath), original);

    // 大小写变体（NTFS 大小写不敏感）：KERNEL.WASM 指向同一文件亦拒
    if (process.platform === 'win32') {
      const upper = path.join(srcDir, 'KERNEL.WASM');
      assert.throws(
        () => packInputs({ inputPaths: [wasmPath], outDir, manifestPath: upper }),
        /清单路径不得覆盖输入/,
      );
      assert.deepEqual(fs.readFileSync(wasmPath), original);
    }
  });
});
