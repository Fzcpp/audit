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
import {
  CORE_BUDGETS,
  CORE_BR_FILE_NAME,
  CORE_FILE_NAME,
  CORE_PACK_SCHEMA,
  normalizeCoreBudgets,
  packCoreBuffer,
  packCoreFile,
  validateCoreManifest,
} from './core-pack.mjs';

export const EXIT_PASS = 0;
export const EXIT_VERIFY_FAIL = 1;
export const EXIT_STRUCTURAL_ERROR = 2;

const VALUE_FLAGS = new Set(['--in', '--out', '--quality', '--lgwin', '--mode', '--manifest', '--core', '--budget-raw', '--budget-brotli', '--budget-single']);
const BOOLEAN_FLAGS = new Set(['--dry-run', '--validate']);
const MODE_ALIASES = new Map([['generic', 0], ['text', 1], ['font', 2]]);

// 预算 flag → 核心预算键（值必须为正整数十进制，收紧语义由
// normalizeCoreBudgets 在打包/校验时强制：超官方硬限即拒绝）。
const BUDGET_FLAG_TO_KEY = new Map([
  ['--budget-raw', 'rawBytes'],
  ['--budget-brotli', 'brotliBytes'],
  ['--budget-single', 'singlePackageBytes'],
]);

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_OUT_DIR = path.join(AUDIT_DIR, 'out', 'wasm-pack');

export function usageText() {
  return [
    'Usage:',
    '  node tools/wasm-pack/pack-wasm-br.mjs --in <wasm文件或目录> [--in <更多>] [--out <输出目录>] [--manifest <清单json>] [--quality 0..11] [--lgwin 10..24] [--mode generic|text|font] [--dry-run]',
    '  node tools/wasm-pack/pack-wasm-br.mjs --core --in <audit_core.wasm> [--out <输出目录>] [--manifest <清单json>] [--budget-raw <B>] [--budget-brotli <B>] [--budget-single <B>] [--quality 0..11] [--lgwin 10..24] [--mode generic|text|font] [--dry-run]',
    '  node tools/wasm-pack/pack-wasm-br.mjs --core --validate --manifest <核心清单json> [--in <audit_core.wasm>] [--budget-raw <B>] [--budget-brotli <B>] [--budget-single <B>]',
    '',
    'Defaults:',
    '  --out        out/wasm-pack/',
    '  --quality    11',
    '  --lgwin      22',
    '  --mode       generic',
    '  --manifest          <out>/wasm-pack.manifest.json（通用）；<out>/wasm-core-pack.manifest.json（--core 打包）',
    '  --budget-raw        4194304（wx 主包 4 MiB 硬限，只准收紧）',
    '  --budget-brotli     4194304',
    '  --budget-single     4194304',
    '',
    'Modes:',
    '  (default)    generic multi-file pack (M73, schema audit-wasm-pack/1)',
    '  --core       single unified-core pack: audit_core.wasm -> audit_core.wasm.br (schema audit-wasm-core-pack/1)',
    '  --core --validate  re-verify a core manifest (round-trip + budgets) without repacking; --in optional (expected bytes)',
    '',
    'Exit codes:',
    '  0  all files packed and brotli round-trip verified (core: also within budgets / manifest valid)',
    '  1  a round-trip / budget verification failed (still prints full report)',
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
    validate: false,
    core: false,
    budgets: {},
    help: false,
  };
  const seenSingle = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') throw new Error(`CLI 参数必须是字符串：${String(arg)}`);
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (flag === '--core') {
      if (eq > 0) throw new Error('参数 --core 不接受取值');
      if (opts.core) throw new Error('参数 --core 重复指定');
      opts.core = true;
      continue;
    }
    if (BOOLEAN_FLAGS.has(flag)) {
      if (eq > 0) throw new Error(`参数 ${flag} 不接受取值`);
      if (flag === '--dry-run') {
        if (opts.dryRun) throw new Error(`参数 ${flag} 重复指定`);
        opts.dryRun = true;
      } else if (flag === '--validate') {
        if (opts.validate) throw new Error(`参数 ${flag} 重复指定`);
        opts.validate = true;
      }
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
    } else if (BUDGET_FLAG_TO_KEY.has(flag)) {
      if (!/^(0|[1-9]\d*)$/.test(value) || Number(value) <= 0) {
        throw new Error(`${flag} 必须是正整数（字节）：${value}`);
      }
      opts.budgets[BUDGET_FLAG_TO_KEY.get(flag)] = Number(value);
    }
  }
  // 模式互斥（fail-closed 在 parse 阶段拦截，不进入 IO）：
  if (opts.validate && !opts.core) throw new Error('--validate 仅支持与 --core 组合（核心清单校验）');
  if (opts.validate && opts.dryRun) throw new Error('--validate 与 --dry-run 不可同时指定');
  if (opts.core && !opts.validate && Object.keys(opts.budgets).length > 0 && opts.inputs.length === 0) {
    // 预算 flag 单独出现但无 --in 时在 runCli 统一报错，这里不提前抛以便提示 --in。
  }
  const hasBudgetFlags = Object.keys(opts.budgets).length > 0;
  if (hasBudgetFlags && !opts.core) {
    throw new Error('--budget-* 仅支持与 --core 组合（通用打包无预算字段）');
  }
  return opts;
}

function isUnderDir(childAbs, dirAbs) {
  const rel = path.relative(dirAbs, childAbs);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  // win32 上 NTFS 大小写不敏感：path.win32.relative('...\\reports','...\\REPORTS\\evil')
  // 返回 '..\\REPORTS\\...' 使大小写敏感的 startsWith('..\\') 误判为「不在目录内」而绕过
  // reports/ 拒写守卫。统一在 win32 下折叠大小写再比对（与 samePathWindowsSafe 同口径）。
  const relCmp = process.platform === 'win32' ? rel.toLowerCase() : rel;
  return !(relCmp === '..' || relCmp.startsWith('..' + path.sep.toLowerCase()));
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

// 供测试注入 AUDIT_DIR 以便覆盖 reports/ 大小写变体守卫（默认取真实 AUDIT_DIR）。
export function isReportsPathForTest(absPath, auditDir = AUDIT_DIR) {
  const root = path.join(auditDir, 'reports');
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
      // 清单不得覆盖输入 wasm（P2-R2-2）：--manifest 若指向某收集到的输入
      // 文件本身，写清单会把源 wasm 洗掉。写盘前（逐文件读入/写出之前，
      // items 收集阶段）对每个已收输入拒绝（大小写不敏感，与核心路径同口径）。
      if (samePathWindowsSafe(manifestAbs, file)) {
        throw new Error(`清单路径不得覆盖输入 wasm 文件：${manifestAbs}（与输入相同：${file}）`);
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

// ── 核心模式：打包 / 校验 ──────────────────────────────────────────

export function formatCoreReport(manifest) {
  const lines = [
    `[wasm-pack-core] schema=${manifest.schemaVersion} evidence=${manifest.evidenceLevel} pass=${manifest.pass} dryRun=${manifest.dryRun} core=${manifest.core}`,
    `[wasm-pack-core] params=${JSON.stringify(manifest.params)} budgets=${JSON.stringify(manifest.budgets)} budgetsPass=${manifest.budgetsPass}`,
  ];
  for (const f of manifest.files) {
    lines.push(
      `[wasm-pack-core] ${f.input} -> ${f.output} original=${f.originalBytes}B compressed=${f.compressedBytes}B saved=${f.savedBytes}B ratio=${f.ratio} sha256=${f.sha256} compressedSha256=${f.compressedSha256} roundTrip=${f.roundTrip} budgetPass=${f.budgetPass}`,
    );
  }
  lines.push(
    `[wasm-pack-core] totals files=${manifest.fileCount} original=${manifest.totals.originalBytes}B compressed=${manifest.totals.compressedBytes}B saved=${manifest.totals.savedBytes}B ratio=${manifest.totals.ratio}`,
  );
  for (const fl of manifest.failures) {
    lines.push(`[wasm-pack-core] FAIL ${fl.input} (${fl.code}): ${fl.message}`);
  }
  return lines.join('\n');
}

export function formatCoreValidateReport(result) {
  const lines = [
    `[wasm-pack-core-validate] ok=${result.ok} roundTripVerified=${result.roundTripVerified}`,
  ];
  for (const e of result.errors) {
    lines.push(`[wasm-pack-core-validate] FAIL (${e.code}): ${e.message}`);
  }
  if (result.ok) lines.push('[wasm-pack-core-validate] manifest OK');
  return lines.join('\n');
}

function runCorePack(opts, params) {
  if (opts.inputs.length !== 1) {
    throw new Error('--core 打包恰需一个 --in <audit_core.wasm> 输入');
  }
  const inputAbs = path.resolve(opts.inputs[0]);
  if (!fs.existsSync(inputAbs)) throw new Error(`核心输入不存在：${inputAbs}`);
  const stat = fs.statSync(inputAbs);
  if (!stat.isFile()) throw new Error(`核心输入必须是文件（不得为目录）：${inputAbs}`);
  const outAbs = path.resolve(opts.outDir || DEFAULT_OUT_DIR);
  if (isReportsPath(outAbs)) {
    throw new Error(`--out 不得指向 reports/（离线实验产物请写 out/ 或临时目录）：${outAbs}`);
  }
  const manifestAbs = opts.manifest ? path.resolve(opts.manifest) : path.join(outAbs, 'wasm-core-pack.manifest.json');
  if (isReportsPath(manifestAbs)) {
    throw new Error(`--manifest 不得指向 reports/：${manifestAbs}`);
  }
  const budgetOverrides = Object.keys(opts.budgets).length > 0 ? opts.budgets : undefined;
  // 超官方硬限的预算在 normalizeCoreBudgets 抛错（fail-closed，exit 2）。
  normalizeCoreBudgets(budgetOverrides);
  const { manifest, manifestAbs: written } = packCoreFile({
    inputPath: opts.inputs[0],
    outDir: opts.outDir || DEFAULT_OUT_DIR,
    manifestPath: opts.manifest,
    params,
    budgetOverrides,
    dryRun: opts.dryRun,
    fs,
    path,
  });
  // 写盘后用真往返复核刚落盘的孪生（dry-run 跳过读回，只做内存往返结论）。
  if (!opts.dryRun) {
    const check = validateCoreManifest(manifest, {
      budgetOverrides,
      readFile: (rel) => fs.readFileSync(path.join(outAbs, ...rel.split('/'))),
      expectedBytes: fs.readFileSync(inputAbs),
    });
    if (!check.ok || !check.roundTripVerified) {
      const detail = check.errors.map((e) => `${e.code}: ${e.message}`).join('; ') || 'roundTripVerified=false';
      throw new Error(`核心落盘后复核失败：${detail}`);
    }
  }
  return { manifest, manifestAbs: written };
}

function runCoreValidate(opts) {
  if (!opts.manifest) {
    throw new Error('--core --validate 必须指定 --manifest <核心清单json>');
  }
  const manifestAbs = path.resolve(opts.manifest);
  if (!fs.existsSync(manifestAbs)) throw new Error(`核心清单不存在：${manifestAbs}`);
  if (isReportsPath(manifestAbs)) {
    // 校验只读：允许读 reports 下的清单做复核（打包写 reports 才拒）。
  }
  let text;
  try {
    text = fs.readFileSync(manifestAbs, 'utf8').replace(/\r\n?/g, '\n');
  } catch (err) {
    throw new Error(`读取核心清单失败 ${manifestAbs}：${err.message}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (err) {
    throw new Error(`核心清单 JSON 解析失败 ${manifestAbs}：${err.message}`);
  }
  if (opts.inputs.length > 1) throw new Error('--core --validate 至多一个 --in <audit_core.wasm> 期望字节输入');
  const budgetOverrides = Object.keys(opts.budgets).length > 0 ? opts.budgets : undefined;
  normalizeCoreBudgets(budgetOverrides);
  let expectedBytes = null;
  let manifestDir = path.dirname(manifestAbs);
  if (opts.inputs.length === 1) {
    const inAbs = path.resolve(opts.inputs[0]);
    if (!fs.existsSync(inAbs)) throw new Error(`期望核心输入不存在：${inAbs}`);
    if (path.basename(inAbs) !== CORE_FILE_NAME) {
      throw new Error(`--in 文件名必须为 ${CORE_FILE_NAME}：${inAbs}`);
    }
    expectedBytes = fs.readFileSync(inAbs);
    // --in 优先，.br 仍从清单同目录读回做真往返。
  }
  // 若显式给了 --out，.br 从 --out 目录读；否则从清单同目录读。
  if (opts.outDir) manifestDir = path.resolve(opts.outDir);
  const result = validateCoreManifest(manifest, {
    budgetOverrides,
    expectedBytes,
    readFile: (rel) => {
      const p = path.join(manifestDir, ...rel.split('/'));
      if (!fs.existsSync(p)) throw new Error(`孪生文件不存在：${p}`);
      return fs.readFileSync(p);
    },
  });
  return { result, manifestAbs };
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
  // 核心校验模式：--in 可选（期望字节），--manifest 必填。
  if (opts.core && opts.validate) {
    try {
      const { result, manifestAbs } = runCoreValidate(opts);
      stdout.write(`${formatCoreValidateReport(result)}\n`);
      stdout.write(`[wasm-pack-core-validate] manifest: ${manifestAbs}\n`);
      return result.ok ? EXIT_PASS : EXIT_VERIFY_FAIL;
    } catch (err) {
      stderr.write(`[wasm-pack-core-validate] STRUCTURAL/INPUT ERROR: ${err.message}\n`);
      return EXIT_STRUCTURAL_ERROR;
    }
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
    if (opts.core) {
      const { manifest, manifestAbs } = runCorePack(opts, params);
      stdout.write(`${formatCoreReport(manifest)}\n`);
      if (!opts.dryRun) stdout.write(`[wasm-pack-core] manifest: ${manifestAbs}\n`);
      return manifest.pass ? EXIT_PASS : EXIT_VERIFY_FAIL;
    }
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

// 供测试/调用方复用的核心入口（等价 CLI 子集，不经 process.argv）。
// 注：reports/ 拒写守卫只在 CLI 层（runCorePack/packInputs）执行；
// packCoreFile 作为库函数调用时不做该检查，调用方须自行保证输出不在 reports/ 下
// （见 core-pack.mjs packCoreFile 文档）。sha256 计算统一走 wasm-pack.mjs 的 sha256Hex。
export { CORE_BUDGETS, CORE_BR_FILE_NAME, CORE_FILE_NAME, CORE_PACK_SCHEMA, normalizeCoreBudgets, packCoreBuffer, packCoreFile, validateCoreManifest };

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
