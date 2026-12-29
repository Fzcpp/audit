#!/usr/bin/env node
// wasm brotli 预压缩 CLI（纯 Node，无第三方依赖）：
//   node tools/wasm-pack/pack-wasm-br.mjs --in <wasm文件或目录> [--in ...]
//     [--out <输出目录>] [--quality 11] [--lgwin 22] [--mode generic|text|font]
//     [--manifest <清单json路径>] [--dry-run]
//
// 行为：
// - 逐输入文件压缩为 <同名>.wasm.br（目录输入递归收集 .wasm，排序后处理）；
//   每文件压缩后立即解压回程验证（长度 + sha256），全过才算 pass。
// - 输出目录默认 out/wasm-pack/（gitignored）；拒绝把输出写到输入文件上、
//   拒绝以 reports/ 为输出根（与既有离线工具拒写 reports 的纪律一致）。
// - 清单 JSON（audit-wasm-pack/1）含每文件原始/压缩尺寸、ratio、savedBytes、
//   双 sha256、brotli 参数与往返结论；清单确定性生成（排序 + 无时间戳字段）。
// - 退出码：0 = 全部 pack + round-trip 通过；1 = 某文件验证失败；
//   2 = 参数/输入/IO 结构错误（fail-closed，不写半成品清单时已落盘的 .br 亦不冒充 pass）。
//
// 证据层级：L1-static-bytes —— 不证明 web/wx 加载器可直接消费 .br。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EVIDENCE_LEVEL,
  WASM_PACK_SCHEMA,
  brRelativePath,
  packWasmBuffer,
  sha256Hex,
  summarizeBytes,
  verifyRoundTrip,
} from './wasm-pack.mjs';

export const EXIT_PASS = 0;
export const EXIT_VERIFY_FAIL = 1;
export const EXIT_STRUCTURAL_ERROR = 2;

const VALUE_FLAGS = new Set(['--in', '--out', '--quality', '--lgwin', '--mode', '--manifest']);
const BOOLEAN_FLAGS = new Set(['--dry-run']);
const MODE_ALIASES = new Map([['generic', 0], ['text', 1], ['font', 2]]);

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_OUT_DIR = path.join(AUDIT_DIR, 'out', 'wasm-pack');

export function usageText() {
  return [
    'Usage:',
    '  node tools/wasm-pack/pack-wasm-br.mjs --in <wasm文件或目录> [--in <更多>] [--out <输出目录>] [--manifest <清单json>] [--quality 0..11] [--lgwin 10..24] [--mode generic|text|font] [--dry-run]',
    '',
    'Defaults:',
    '  --out        out/wasm-pack/',
    '  --quality    11',
    '  --lgwin      22',
    '  --mode       generic',
    '  --manifest   <out>/wasm-pack.manifest.json',
    '',
    'Exit codes:',
    '  0  all files packed and brotli round-trip verified',
    '  1  a round-trip verification failed (still prints full report)',
    '  2  invalid args / invalid input / IO error (fail-closed)',
  ].join('\n');
}

export function parseArgs(argv) {
  if (!Array.isArray(argv)) throw new Error('argv 必须是字符串数组');
  const opts = {
    inputs: [],
    outDir: null,
    manifest: null,
    quality: null,
    lgwin: null,
    mode: null,
    dryRun: false,
    help: false,
  };
  const seenSingle = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') throw new Error(`CLI 参数必须是字符串：${String(arg)}`);
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (BOOLEAN_FLAGS.has(flag)) {
      if (eq > 0) throw new Error(`参数 ${flag} 不接受取值`);
      if (opts.dryRun) throw new Error(`参数 ${flag} 重复指定`);
      opts.dryRun = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) throw new Error(`未知或不支持的参数：${arg}`);
    let value;
    if (eq > 0) value = arg.slice(eq + 1);
    else { value = argv[i + 1]; i += 1; }
    if (typeof value !== 'string' || value.length === 0 || (value.startsWith('--') && value !== '--')) {
      throw new Error(`参数 ${flag} 缺少有效取值`);
    }
    if (flag === '--in') { opts.inputs.push(value); continue; }
    if (seenSingle.has(flag)) throw new Error(`参数 ${flag} 重复指定`);
    seenSingle.add(flag);
    if (flag === '--out') opts.outDir = value;
    else if (flag === '--manifest') opts.manifest = value;
    else if (flag === '--quality') {
      if (!/^(0|[1-9]\d*)$/.test(value)) throw new Error(`--quality 必须是整数：${value}`);
      opts.quality = Number(value);
    } else if (flag === '--lgwin') {
      if (!/^(0|[1-9]\d*)$/.test(value)) throw new Error(`--lgwin 必须是整数：${value}`);
      opts.lgwin = Number(value);
    } else if (flag === '--mode') {
      if (!MODE_ALIASES.has(value)) throw new Error(`--mode 仅支持 generic|text|font：${value}`);
      opts.mode = MODE_ALIASES.get(value);
    }
  }
  return opts;
}

function isUnderDir(childAbs, dirAbs) {
  const rel = path.relative(dirAbs, childAbs);
  return rel === '' || (!rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function samePathWindowsSafe(a, b) {
  const na = path.resolve(a).toLowerCase();
  const nb = path.resolve(b).toLowerCase();
  return na === nb;
}

function isReportsPath(absPath) {
  const root = path.join(AUDIT_DIR, 'reports');
  return isUnderDir(absPath, root);
}

function collectWasmFiles(inputAbs) {
  const stat = fs.statSync(inputAbs);
  if (stat.isFile()) {
    if (!inputAbs.toLowerCase().endsWith('.wasm')) {
      throw new Error(`输入文件必须以 .wasm 结尾：${inputAbs}`);
    }
    return [inputAbs];
  }
  if (!stat.isDirectory()) throw new Error(`输入不是文件或目录：${inputAbs}`);
  const found = [];
  const stack = [inputAbs];
  while (stack.length > 0) {
    const dir = stack.pop();
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && e.name.toLowerCase().endsWith('.wasm')) found.push(full);
    }
  }
  found.sort();
  return found;
}

function toPosixRel(absPath, baseAbs) {
  return path.relative(baseAbs, absPath).split(path.sep).join('/');
}

export function packInputs({ inputPaths, outDir, manifestPath, params = {}, dryRun = false }) {
  if (!Array.isArray(inputPaths) || inputPaths.length === 0) {
    throw new Error('至少需要一个 --in 输入');
  }
  const outAbs = path.resolve(outDir || DEFAULT_OUT_DIR);
  if (isReportsPath(outAbs)) {
    throw new Error(`--out 不得指向 reports/（离线实验产物请写 out/ 或临时目录）：${outAbs}`);
  }
  const manifestAbs = manifestPath ? path.resolve(manifestPath) : path.join(outAbs, 'wasm-pack.manifest.json');
  if (isReportsPath(manifestAbs)) {
    throw new Error(`--manifest 不得指向 reports/：${manifestAbs}`);
  }

  // 收集全部文件并派生相对路径；目录输入以该目录为相对基准，单文件输入仅用文件名。
  const items = [];
  for (const rawInput of inputPaths) {
    const inputAbs = path.resolve(rawInput);
    if (!fs.existsSync(inputAbs)) throw new Error(`输入不存在：${inputAbs}`);
    const stat = fs.statSync(inputAbs);
    const files = collectWasmFiles(inputAbs);
    for (const file of files) {
      const rel = stat.isFile() ? path.basename(file) : toPosixRel(file, inputAbs);
      const brRel = brRelativePath(rel);
      const outFileAbs = path.resolve(outAbs, ...brRel.split('/'));
      if (!isUnderDir(outFileAbs, outAbs)) {
        throw new Error(`输出路径越出 --out 目录，拒绝：${brRel}`);
      }
      if (samePathWindowsSafe(outFileAbs, file) || samePathWindowsSafe(outFileAbs, manifestAbs)) {
        throw new Error(`输出路径不得覆盖输入或清单文件：${brRel}`);
      }
      items.push({ inputAbs: file, rel, brRel, outFileAbs });
    }
  }
  if (items.length === 0) throw new Error('--in 未收集到任何 .wasm 文件');
  // 多个 --in 派生同名输出 = 冲突，fail-closed 而非后写覆盖。
  const seenOut = new Map();
  for (const it of items) {
    const key = it.outFileAbs.toLowerCase();
    if (seenOut.has(key)) {
      throw new Error(`多个输入派生同一输出路径，拒绝覆盖：${it.brRel}（${seenOut.get(key)} 与 ${it.inputAbs}）`);
    }
    seenOut.set(key, it.inputAbs);
  }
  items.sort((a, b) => (a.brRel < b.brRel ? -1 : a.brRel > b.brRel ? 1 : 0));

  const files = [];
  const failures = [];
  let totalOriginal = 0;
  let totalCompressed = 0;
  for (const it of items) {
    const original = fs.readFileSync(it.inputAbs);
    const { compressed, params: usedParams } = packWasmBuffer(original, params);
    const verify = verifyRoundTrip(original, compressed);
    const entry = {
      input: it.rel,
      output: it.brRel,
      ...summarizeBytes(original.length, compressed.length),
      sha256: sha256Hex(original),
      compressedSha256: sha256Hex(compressed),
      brotli: usedParams,
      roundTrip: verify.ok ? 'ok' : verify.code,
    };
    if (!verify.ok) {
      failures.push({ input: it.rel, output: it.brRel, code: verify.code, message: verify.message });
      entry.roundTrip = verify.code;
    } else if (!dryRun) {
      fs.mkdirSync(path.dirname(it.outFileAbs), { recursive: true });
      const tmpPath = `${it.outFileAbs}.tmp-${process.pid}`;
      try {
        fs.writeFileSync(tmpPath, compressed);
        fs.renameSync(tmpPath, it.outFileAbs);
      } catch (err) {
        try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
        throw new Error(`写入压缩产物失败 ${it.outFileAbs}：${err.message}`);
      }
    }
    files.push(entry);
    totalOriginal += original.length;
    totalCompressed += compressed.length;
  }

  const totals = summarizeBytes(totalOriginal, totalCompressed);
  const firstParams = files.length > 0 ? files[0].brotli : null;
  const manifest = {
    schemaVersion: WASM_PACK_SCHEMA,
    evidenceLevel: EVIDENCE_LEVEL,
    pass: failures.length === 0,
    dryRun: dryRun === true,
    params: firstParams,
    totals,
    fileCount: files.length,
    files,
    failures,
  };

  if (!dryRun) {
    fs.mkdirSync(path.dirname(manifestAbs), { recursive: true });
    const tmpPath = `${manifestAbs}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpPath, manifestAbs);
    } catch (err) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      throw new Error(`写入清单失败 ${manifestAbs}：${err.message}`);
    }
  }
  return { manifest, manifestAbs, outAbs };
}

export function formatReport(manifest) {
  const lines = [
    `[wasm-pack] schema=${manifest.schemaVersion} evidence=${manifest.evidenceLevel} pass=${manifest.pass} dryRun=${manifest.dryRun}`,
    `[wasm-pack] params=${JSON.stringify(manifest.params)}`,
  ];
  for (const f of manifest.files) {
    lines.push(
      `[wasm-pack] ${f.input} -> ${f.output} original=${f.originalBytes}B compressed=${f.compressedBytes}B saved=${f.savedBytes}B ratio=${f.ratio} roundTrip=${f.roundTrip}`,
    );
  }
  lines.push(
    `[wasm-pack] totals files=${manifest.fileCount} original=${manifest.totals.originalBytes}B compressed=${manifest.totals.compressedBytes}B saved=${manifest.totals.savedBytes}B ratio=${manifest.totals.ratio}`,
  );
  for (const fl of manifest.failures) {
    lines.push(`[wasm-pack] FAIL ${fl.input} (${fl.code}): ${fl.message}`);
  }
  return lines.join('\n');
}

export function runCli(argv = process.argv.slice(2), streams = {}) {
  const stdout = streams.stdout || process.stdout;
  const stderr = streams.stderr || process.stderr;
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    stderr.write(`[wasm-pack] 参数错误：${err.message}\n`);
    stderr.write(`${usageText()}\n`);
    return EXIT_STRUCTURAL_ERROR;
  }
  if (opts.help) {
    stdout.write(`${usageText()}\n`);
    return EXIT_PASS;
  }
  if (opts.inputs.length === 0) {
    stderr.write('[wasm-pack] 参数错误：至少需要一个 --in 输入\n');
    stderr.write(`${usageText()}\n`);
    return EXIT_STRUCTURAL_ERROR;
  }
  const params = {};
  if (opts.quality !== null) params.quality = opts.quality;
  if (opts.lgwin !== null) params.lgwin = opts.lgwin;
  if (opts.mode !== null) params.mode = opts.mode;
  try {
    const { manifest, manifestAbs } = packInputs({
      inputPaths: opts.inputs,
      outDir: opts.outDir,
      manifestPath: opts.manifest,
      params,
      dryRun: opts.dryRun,
    });
    stdout.write(`${formatReport(manifest)}\n`);
    if (!opts.dryRun) stdout.write(`[wasm-pack] manifest: ${manifestAbs}\n`);
    return manifest.pass ? EXIT_PASS : EXIT_VERIFY_FAIL;
  } catch (err) {
    stderr.write(`[wasm-pack] STRUCTURAL/INPUT ERROR: ${err.message}\n`);
    return EXIT_STRUCTURAL_ERROR;
  }
}

function isInvokedAsMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const invokedPath = path.resolve(process.argv[1]);
  if (invokedPath === selfPath) return true;
  try {
    const a = fs.realpathSync(invokedPath);
    const b = fs.realpathSync(selfPath);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isInvokedAsMainModule()) {
  process.exitCode = runCli(process.argv.slice(2));
}
