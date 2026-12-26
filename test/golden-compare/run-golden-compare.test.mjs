import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { parseArgs, runCompare, main, readJsonLf, writeJsonLf } from '../../tools/golden-compare/run-golden-compare.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'golden-compare', 'run-golden-compare.mjs');

function getMainCheckoutRoot(auditDir) {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(auditDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    return commonDir ? path.dirname(path.resolve(commonDir)) : null;
  } catch {
    return null;
  }
}

const MAIN_CHECKOUT_ROOT = getMainCheckoutRoot(AUDIT_DIR);

function typoraRootCandidates() {
  return [
    process.env.AUDIT_TYPORA_ROOT,
    path.resolve(AUDIT_DIR, '..', 'typora-wt-audit'),
    MAIN_CHECKOUT_ROOT && path.join(MAIN_CHECKOUT_ROOT, 'typora-wt-audit'),
  ].filter(Boolean);
}

function resolvePixelmatch() {
  const candidates = typoraRootCandidates().map((root) => path.join(root, 'package.json'));
  for (const pkg of candidates) {
    if (!fs.existsSync(pkg)) continue;
    try {
      const mod = createRequire(pkg)('pixelmatch');
      return typeof mod === 'function' ? mod : mod.default;
    } catch { /* next */ }
  }
  return null;
}

function makePng(width, height, fill = [50, 60, 70, 255]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = fill[0]; data[i * 4 + 1] = fill[1]; data[i * 4 + 2] = fill[2]; data[i * 4 + 3] = fill[3];
  }
  return { width, height, data };
}

function writeFakePngViaPngjs(dir, name, png) {
  for (const root of typoraRootCandidates()) {
    const pkg = path.join(root, 'package.json');
    if (!fs.existsSync(pkg)) continue;
    try {
      const { PNG } = createRequire(pkg)('pngjs');
      const out = new PNG({ width: png.width, height: png.height });
      out.data.set(png.data);
      const file = path.join(dir, name);
      fs.writeFileSync(file, PNG.sync.write(out));
      return file;
    } catch { /* next */ }
  }
  return null;
}

test('CLI parseArgs：支持空格与 = 两种形式、布尔开关与 --no-text', () => {
  const cfg = parseArgs([
    '--reference', 'a.png', '--golden=g.json', '--candidate', 'b.png',
    '--boxes', 'boxes.json', '--out', 'out.json', '--mode', 'golden', '--no-text',
  ]);
  assert.equal(cfg.reference, 'a.png');
  assert.equal(cfg.golden, 'g.json');
  assert.equal(cfg.candidate, 'b.png');
  assert.equal(cfg.boxes, 'boxes.json');
  assert.equal(cfg.out, 'out.json');
  assert.equal(cfg.mode, 'golden');
  assert.equal(cfg.text, false);
  assert.throws(() => parseArgs(['--bogus-flag', '1']), /未知参数/);
});

test('CLI LF 契约：读 CRLF JSON 自动归一 LF，写文件为 LF 结尾且无 CR', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm57-lf-'));
  try {
    const inFile = path.join(tmp, 'in.json');
    fs.writeFileSync(inFile, '{\r\n  "a": 1,\r\n  "b": [1, 2]\r\n}\r\n', 'utf8');
    assert.deepEqual(readJsonLf(inFile), { a: 1, b: [1, 2] });
    const outFile = path.join(tmp, 'sub', 'out.json');
    writeJsonLf(outFile, { pass: true });
    const raw = fs.readFileSync(outFile, 'utf8');
    assert.ok(!raw.includes('\r'));
    assert.ok(raw.endsWith('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI 纯离线对拍：runCompare 与 main 进程内调用（正例 PASS、0.51px 盒差负例 FAIL）', async (t) => {
  const pm = resolvePixelmatch();
  if (!pm) return t.skip('未找到真实 pixelmatch');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm57-cli-'));
  try {
    const ref = makePng(32, 32, [10, 20, 30, 255]);
    const refFile = writeFakePngViaPngjs(tmp, 'ref.png', ref);
    if (!refFile) return t.skip('未找到 pngjs 写测试 PNG');
    const candFile = writeFakePngViaPngjs(tmp, 'cand.png', ref);
    const golden = {
      viewport: { width: 32, height: 32 },
      nodes: [{ path: 'body', layout: [0, 0, 32, 32], textRects: [], lines: [] }],
    };
    const goldenFile = path.join(tmp, 'golden.json');
    fs.writeFileSync(goldenFile, JSON.stringify(golden), 'utf8');

    const boxesFile = path.join(tmp, 'boxes.json');
    fs.writeFileSync(boxesFile, JSON.stringify({ nodes: [{ path: 'body', layout: [0, 0, 32, 32], lines: [] }] }), 'utf8');
    const outFile = path.join(tmp, 'report.json');

    const good = await runCompare({
      reference: refFile, golden: goldenFile, candidate: candFile, boxes: boxesFile,
      out: outFile, pixelmatch: pm,
    });
    assert.equal(good.report.pass, true);
    assert.ok(fs.existsSync(outFile));
    const saved = readJsonLf(outFile);
    assert.equal(saved.schema, 'audit-golden-compare/v1');
    assert.equal(saved.pass, true);

    // 0.51px 盒差 → CLI 退出码 1
    const badBoxes = path.join(tmp, 'bad-boxes.json');
    fs.writeFileSync(badBoxes, JSON.stringify({ nodes: [{ path: 'body', layout: [0.51, 0, 32, 32], lines: [] }] }), 'utf8');
    const code = await main(['--reference', refFile, '--golden', goldenFile, '--candidate', candFile, '--boxes', badBoxes]);
    assert.equal(code, 1);

    // 缺参数 / Windows 下拒绝 --capture-url 启动浏览器 → 退出码 2（不启动浏览器）
    assert.equal(await main(['--golden', goldenFile]), 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI 安全红线：Windows 本机调用 --capture-url 直接拒绝，绝不启动浏览器', async (t) => {
  if (process.platform !== 'win32') return t.skip('仅 Windows 平台验证本机禁浏览器护栏');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm57-win-'));
  try {
    const goldenFile = path.join(tmp, 'g.json');
    fs.writeFileSync(goldenFile, JSON.stringify({ viewport: { width: 10, height: 10 }, nodes: [] }), 'utf8');
    // 先写一个最小合法 PNG 作为 --reference（CLI 会读它再进入 captureFromPage）
    const refFile = writeFakePngViaPngjs(tmp, 'ref.png', makePng(10, 10));
    if (!refFile) return t.skip('未找到 pngjs');
    const code = await main(['--reference', refFile, '--golden', goldenFile, '--capture-url', 'http://127.0.0.1:1/']);
    assert.equal(code, 2, 'Windows 本机 --capture-url 必须以环境/用法错误码 2 拒绝');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI 源码不含 eval( / new Function，核心模块保持纯 ESM', () => {
  const src = fs.readFileSync(CLI_PATH, 'utf8').replace(/\r\n?/g, '\n');
  assert.ok(!src.includes('eval' + '(') && !src.includes('new ' + 'Function'));
});
