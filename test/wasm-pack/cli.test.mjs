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

function wasmFixture(repeat = 32) {
  const head = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const body = Buffer.alloc(repeat * 16, 0x62);
  for (let i = 0; i < repeat; i += 1) body.writeUInt32LE(i * 7, i * 16);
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

test('M73 CLI happy path: exit 0, .br written, manifest round-trip + totals consistent', () => {
  withTempDir('m73-cli-', (dir) => {
    const wasmPath = path.join(dir, 'kernel.wasm');
    const original = wasmFixture();
    fs.writeFileSync(wasmPath, original);
    const outDir = path.join(dir, 'packed');
    const r = runCli(['--in', wasmPath, '--out', outDir]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[wasm-pack\] kernel\.wasm -> kernel\.wasm\.br/);

    const compressed = fs.readFileSync(path.join(outDir, 'kernel.wasm.br'));
    assert.deepEqual(brotliDecompressSync(compressed), original);

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'wasm-pack.manifest.json'), 'utf8'));
    assert.equal(manifest.pass, true);
    assert.equal(manifest.totals.originalBytes, original.length);
    assert.equal(manifest.totals.compressedBytes, compressed.length);
    assert.equal(manifest.files[0].roundTrip, 'ok');
    assert.ok(manifest.totals.ratio < 1);
  });
});

test('M73 CLI fail-closed: missing --in / unknown flag / non-wasm input exit 2 and write nothing', () => {
  withTempDir('m73-cli-fail-', (dir) => {
    const outDir = path.join(dir, 'packed');
    const noIn = runCli(['--out', outDir]);
    assert.equal(noIn.status, 2);
    assert.match(noIn.stderr, /--in/);
    assert.equal(fs.existsSync(outDir), false);

    const unknown = runCli(['--in', 'x.wasm', '--nope']);
    assert.equal(unknown.status, 2);

    const txt = path.join(dir, 'notwasm.wasm');
    fs.writeFileSync(txt, 'not a wasm at all........');
    const bad = runCli(['--in', txt, '--out', outDir]);
    assert.equal(bad.status, 2);
    assert.equal(fs.existsSync(path.join(outDir, 'notwasm.wasm.br')), false);
  });
});

test('M73 CLI --help exit 0; --dry-run exit 0 and writes nothing', () => {
  withTempDir('m73-cli-dry-', (dir) => {
    const h = runCli(['--help']);
    assert.equal(h.status, 0);
    assert.match(h.stdout, /Usage:/);

    const wasmPath = path.join(dir, 'k.wasm');
    fs.writeFileSync(wasmPath, wasmFixture(4));
    const outDir = path.join(dir, 'packed');
    const dry = runCli(['--in', wasmPath, '--out', outDir, '--dry-run']);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /dryRun=true/);
    assert.equal(fs.existsSync(outDir), false);
  });
});

test('M105 CLI P2-R2-2 generic pack: --manifest == input exit 2 and source preserved', () => {
  withTempDir('m105-cli-p2r22-', (dir) => {
    const wasmPath = path.join(dir, 'kernel.wasm');
    const original = wasmFixture(8);
    fs.writeFileSync(wasmPath, original);
    const outDir = path.join(dir, 'packed');

    // 通用模式 --manifest 指向输入 wasm 本身 → exit 2，源文件不被清单 JSON 覆盖
    const r = runCli(['--in', wasmPath, '--out', outDir, '--manifest', wasmPath]);
    assert.equal(r.status, 2, `stdout=${r.stdout} stderr=${r.stderr}`);
    assert.match(r.stderr, /清单路径不得覆盖输入/);
    assert.deepEqual(fs.readFileSync(wasmPath), original, '源 wasm 字节必须逐字节保留');
  });
});
