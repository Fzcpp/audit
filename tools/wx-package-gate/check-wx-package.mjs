import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  formatPackageGateReport,
  resolveCliExitCode,
  runPackageGate,
} from './package-gate.mjs';

export const EXIT_PASS = 0;
export const EXIT_SIZE_LIMIT_FAIL = 1;
export const EXIT_STRUCTURAL_ERROR = 2;

const VALUE_FLAGS = new Set(['--dir', '--zip', '--manifest', '--json', '--audit-wasm-mode']);
const BOOLEAN_FLAGS = new Set(['--require-audit-wasm']);
const AUDIT_WASM_MODE_VALUES = new Set(['core', 'legacy-two-wasm']);

export function parseCheckWxPackageArgs(argv) {
  if (!Array.isArray(argv)) {
    throw new Error('argv 必须是字符串数组');
  }
  const options = {
    dir: null,
    zip: null,
    manifest: null,
    json: null,
    requireAuditWasm: false,
    auditWasmMode: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') {
      throw new Error(`CLI 参数必须是字符串：${String(arg)}`);
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    const eqIndex = arg.indexOf('=');
    const flag = eqIndex > 0 && arg.startsWith('--') ? arg.slice(0, eqIndex) : arg;
    if (BOOLEAN_FLAGS.has(flag)) {
      if (eqIndex > 0 && arg.startsWith('--')) {
        throw new Error(`参数 ${flag} 不接受取值（布尔开关，硬门阈值与退出码不可通过 CLI 绕过）`);
      }
      if (options.requireAuditWasm === true) {
        throw new Error(`参数 ${flag} 重复指定，拒绝用最后一个值覆盖前面的值以免误判检查对象`);
      }
      options.requireAuditWasm = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) {
      throw new Error(`未知或不支持的参数：${arg}（硬门阈值与退出码不可通过 CLI 绕过）`);
    }
    let value;
    if (eqIndex > 0 && arg.startsWith('--')) {
      value = arg.slice(eqIndex + 1);
    } else {
      value = argv[i + 1];
      i += 1;
    }
    if (typeof value !== 'string' || value.length === 0 || (value.startsWith('--') && value !== '--')) {
      throw new Error(`参数 ${flag} 缺少有效取值`);
    }
    const valueKey = flag === '--dir' ? 'dir'
      : flag === '--zip' ? 'zip'
        : flag === '--manifest' ? 'manifest'
          : flag === '--json' ? 'json'
            : 'auditWasmMode';
    if (options[valueKey] !== null) {
      throw new Error(`参数 ${flag} 重复指定，拒绝用最后一个值覆盖前面的值以免误判检查对象`);
    }
    if (flag === '--audit-wasm-mode') {
      if (!AUDIT_WASM_MODE_VALUES.has(value)) {
        throw new Error(`参数 --audit-wasm-mode 取值非法：${value}（仅支持 core / legacy-two-wasm；legacy-two-wasm 为显式 legacy 双 wasm 模式）`);
      }
    }
    if (flag === '--dir') options.dir = value;
    else if (flag === '--zip') options.zip = value;
    else if (flag === '--manifest') options.manifest = value;
    else if (flag === '--json') options.json = value;
    else if (flag === '--audit-wasm-mode') options.auditWasmMode = value;
  }
  return options;
}

export function usageText() {
  return [
    'Usage:',
    '  node tools/wx-package-gate/check-wx-package.mjs --dir <目录> [--manifest <game.json路径>] [--json <输出json路径>] [--require-audit-wasm] [--audit-wasm-mode core|legacy-two-wasm]',
    '  node tools/wx-package-gate/check-wx-package.mjs --zip <zip路径> [--manifest <zip内路径或外部game.json路径>] [--json <输出json路径>] [--require-audit-wasm] [--audit-wasm-mode core|legacy-two-wasm]',
    '',
    'Limits (hard fail, never warn-pass):',
    '  main            <= 4,194,304 B (4 MiB, official; advisory warn line 3.8 MiB)',
    '  total           <= 31,457,280 B (30 MiB, official)',
    '  independent sub <= 4,194,304 B (4 MiB, official)',
    '  normal sub      uncapped (official: no per-package limit; only total 30 MiB binds, ADR-029)',
    '',
    'Audit wasm placement (M1460/M1491/M186/M196, fail-closed when enabled):',
    '  Auto-enabled when the package or manifest carries an audit wasm entry',
    '  (audit-wasm/audit_core.wasm, audit-wasm/audit_core.wasm.br, or the',
    '  explicit legacy audit-wasm/audit_layout_kernel.wasm /',
    '  audit_font_shaper.wasm); --require-audit-wasm forces it for any package.',
    '  Default mode is `core` (M186 single-core final form): the unified',
    '  audit-wasm/audit_core.wasm must exist at the canonical path, exceed',
    '  50,000 B and match manifest byte sizes when declared; when readable',
    '  bytes are available (dir/ZIP) it must pass final-form validation against',
    '  the pinned audit-core 112-export surface (import-free) and declared sizes',
    '  must equal readable lengths (M92-R2). Any audit-wasm/audit_core.wasm.br',
    '  twin, when present, must brotli-decompress (budget bounded, floor on',
    '  decompressed bytes) to the same pinned module and agree byte-for-byte',
    '  with the shipped plain module.',
    '  Explicit legacy mode (--audit-wasm-mode legacy-two-wasm, or manifest',
    '  entries flagged legacyTwoWasm / declaring the legacy canonical paths)',
    '  validates the legacy pair audit-wasm/audit_layout_kernel.wasm +',
    '  audit-wasm/audit_font_shaper.wasm (and their .wasm.br twins) instead.',
    '  In both modes stray audit-named .wasm.br files outside the canonical',
    '  twin paths are rejected; legacy typora layout_kernel.wasm must be absent;',
    '  .faf1 / *.fontasset FontAsset files must live in subpackages only',
    '  (never the main package).',
    '',
    '  Contract (M92-R2): build-wx auditWasmOverrides substitute wasm',
    '  artifact bytes only -- they never bypass this gate. A substituted',
    '  module must itself be import-free with the pinned export surface,',
    '  or the build gate fails closed (AUDIT_WASM_FINAL_FORM_*). Probe-only',
    '  builds with placeholder wasm use stageAuditWasm:false / runGate:false.',
    '',
    'Bundle-limits metadata (M92): game.json bundleLimits {mainBytes?,',
    'totalBytes?, independentSubpackageBytes?} may only tighten the hard',
    'limits above; relaxing or malformed metadata is a structural error.',
    '',
    'Exit codes:',
    '  0  all size + placement gates pass',
    '  1  size or placement gate failure (report printed completely before exit via process.exitCode)',
    '  2  invalid CLI args / invalid manifest / unsafe root or zip path / IO error',
  ].join('\n');
}

function writeJsonReport(jsonPath, payload) {
  const absPath = path.resolve(jsonPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  const tempPath = `${absPath}.tmp-${process.pid}-${Date.now()}`;
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    fs.writeFileSync(tempPath, text, { encoding: 'utf8' });
    fs.renameSync(tempPath, absPath);
  } catch (err) {
    try { fs.rmSync(tempPath, { force: true }); } catch { /* ignore cleanup error */ }
    throw new Error(`写入 --json 报告失败 ${absPath}：${err.message}`);
  }
  return absPath;
}

export function runCli(argv = process.argv.slice(2), streams = {}) {
  const stdout = streams.stdout || process.stdout;
  const stderr = streams.stderr || process.stderr;

  let opts;
  try {
    opts = parseCheckWxPackageArgs(argv);
  } catch (err) {
    stderr.write(`[wx-package-gate] 参数错误：${err.message}\n`);
    stderr.write(`${usageText()}\n`);
    return EXIT_STRUCTURAL_ERROR;
  }

  if (opts.help) {
    stdout.write(`${usageText()}\n`);
    return EXIT_PASS;
  }

  try {
    const result = runPackageGate({
      dir: opts.dir,
      zip: opts.zip,
      manifest: opts.manifest,
      requireAuditWasm: opts.requireAuditWasm === true,
      auditWasmMode: opts.auditWasmMode ?? undefined,
    });
    result.cli = {
      dir: opts.dir,
      zip: opts.zip,
      manifest: opts.manifest,
      json: opts.json ? path.resolve(opts.json) : null,
      requireAuditWasm: opts.requireAuditWasm === true,
      auditWasmMode: opts.auditWasmMode,
    };

    stdout.write(`${formatPackageGateReport(result)}\n`);
    stderr.write(result.pass
      ? '[wx-package-gate] PASS: all wx package size hard gates passed (L1-static bytes only; L3/L4 not verified).\n'
      : `[wx-package-gate] FAIL: ${result.failures.length} package gate failure(s); exitCode=${result.exitCode}.\n`);

    if (opts.json) {
      const written = writeJsonReport(opts.json, result);
      stdout.write(`[wx-package-gate] wrote JSON report: ${written}\n`);
    }

    // docs/07:542 明确：先完整打印报告再以 process.exitCode 结束，绝不 process.exit 提前截断输出。
    return resolveCliExitCode(result);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    const code = err && err.code ? err.code : 'ERROR';
    stderr.write(`[wx-package-gate] STRUCTURAL/INPUT ERROR [${code}]: ${message}\n`);
    stderr.write('--- partial/full human summary unavailable due to invalid package structure ---\n');

    if (opts.json) {
      const errorReport = {
        schemaVersion: 'wx-package-gate/1',
        pass: false,
        exitCode: EXIT_STRUCTURAL_ERROR,
        error: { code, message, name: (err && err.name) || 'Error' },
        cli: opts,
      };
      try {
        const written = writeJsonReport(opts.json, errorReport);
        stderr.write(`[wx-package-gate] wrote JSON error report: ${written}\n`);
      } catch (writeErr) {
        stderr.write(`[wx-package-gate] ${writeErr.message}\n`);
      }
    }
    return EXIT_STRUCTURAL_ERROR;
  }
}

function isInvokedAsMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const invokedPath = path.resolve(process.argv[1]);
  if (invokedPath === selfPath) return true;
  try {
    return fs.realpathSync(invokedPath) === fs.realpathSync(selfPath);
  } catch {
    return false;
  }
}

if (isInvokedAsMainModule()) {
  process.exitCode = runCli(process.argv.slice(2));
}
