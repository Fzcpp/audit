#!/usr/bin/env node
// Unified-core wasm export gate CLI (pure Node, no third-party deps):
//   node tools/air-core-gate/check-core.mjs <core.wasm>
//     [--abi 1|2|3|4|5] [--br-required | --br-auto | --br-off]
//     [--expect-file <json>] [--probe-abi]
//     [--json-out <path>] [--allow-reports-write]
//
// Behaviour:
// - Reads exactly one wasm input (positional), validates it with
//   evaluateCoreGate (see core-gate.mjs) and prints a deterministic
//   text summary to stdout; the full JSON report is available via
//   --json-out. No report is written without --json-out.
// - --abi selects the core ABI profile: 1 (default during the dual-artifact
//   compatibility window: 112 exports / abi 1 / caps 0x7e), 2 (159 exports =
//   156 functions + 3 linker / abi 2 / caps 0xffe), 3 (base 175 exports =
//   172 functions + 3 linker / abi 3 / caps 0x1ffe; the 3 optional
//   content-info exports `air_style_content_*` are accepted all-or-nothing,
//   giving 178 exports when present), 4 (196 exports = 193 functions +
//   3 linker / abi 4 / caps 0x7ffe; exact single surface, no optional group)
//   or 5 (242 exports = 239 functions + 3 linker / abi 5 / caps 0x3fffffe;
//   exact single surface, no optional group).
// - Brotli twin: looked up as <input>.br next to the input. `auto` (default)
//   passes when it is absent, `required` fails when absent; when present it
//   must brotli-round-trip to the exact input bytes in every mode that
//   enables it.
// - --probe-abi instantiates the module with zero imports and calls
//   air_core_abi_version() / air_core_capabilities(), asserting the values
//   expected by the selected ABI profile.
// - Reports under reports/ are refused unless --allow-reports-write is
//   given (same discipline as the other offline gates). The --json-out path
//   must not overwrite the input wasm, the twin or the expect file.
//
// Exit codes (fail-closed):
//   0  gate pass (all checks ok)
//   1  gate fail (a check failed; full report still printed/written)
//   2  argument / input / IO structural error (no report is produced)
//
// Evidence level: L1-static-bytes (see GATE_SCHEMA in core-gate.mjs).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EXIT_GATE_FAIL,
  EXIT_PASS,
  EXIT_STRUCTURAL_ERROR,
  evaluateCoreGate,
  formatReport,
  normalizeExpectedList,
  parseExpectFileDocument,
} from './core-gate.mjs';

export { EXIT_GATE_FAIL, EXIT_PASS, EXIT_STRUCTURAL_ERROR };

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const VALUE_FLAGS = new Set(['--abi', '--br-mode', '--expect-file', '--json-out']);
const BOOLEAN_FLAGS = new Set(['--br-required', '--br-auto', '--br-off', '--probe-abi', '--allow-reports-write']);

export function usageText() {
  return [
    'Usage:',
    '  node tools/air-core-gate/check-core.mjs <core.wasm> [--abi 1|2|3|4|5] [--br-required|--br-auto|--br-off] [--expect-file <json>] [--probe-abi] [--json-out <path>] [--allow-reports-write]',
    '',
    'Checks (fail-closed): magic/version, 0 imports, single memory, expected exports (default --abi 1: pinned 112; --abi 2: pinned 159; --abi 3: pinned 175 base = 172 functions + 3 linker, with the 3 content-info exports accepted all-or-nothing -> 178; --abi 4: pinned 196 = 193 functions + 3 linker; --abi 5: pinned 242 = 239 functions + 3 linker, exact single surfaces), brotli twin, optional ABI probe asserting the profile abi/caps (v1: 1/0x7e, v2: 2/0xffe, v3: 3/0x1ffe, v4: 4/0x7ffe, v5: 5/0x3fffffe).',
    '',
    'Twin lookup: <input>.wasm.br next to the input. Default --br-auto: absent twin passes, present twin must round-trip.',
    '',
    'Exit codes:',
    '  0  all checks pass',
    '  1  a check failed (report still printed / written)',
    '  2  invalid args / invalid input / IO error (no report produced)',
  ].join('\n');
}

export function parseArgs(argv) {
  if (!Array.isArray(argv)) throw new Error('argv 必须是字符串数组');
  const opts = {
    input: null,
    abi: 1,
    brMode: 'auto',
    expectFile: null,
    jsonOut: null,
    probeAbi: false,
    allowReportsWrite: false,
    help: false,
  };
  let brModeExplicit = false;
  const seenSingle = new Map();
  const seenBool = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') throw new Error(`CLI 参数必须是字符串：${String(arg)}`);
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=');
      const flag = eq > 0 ? arg.slice(0, eq) : arg;
      if (BOOLEAN_FLAGS.has(flag)) {
        if (eq > 0) throw new Error(`参数 ${flag} 不接受取值`);
        if (seenBool.has(flag)) throw new Error(`参数 ${flag} 重复指定`);
        seenBool.add(flag);
        if (flag === '--probe-abi') opts.probeAbi = true;
        else if (flag === '--allow-reports-write') opts.allowReportsWrite = true;
        else {
          if (brModeExplicit) throw new Error('--br-mode / --br-required / --br-auto / --br-off 互斥，只能指定一个');
          brModeExplicit = true;
          opts.brMode = flag === '--br-required' ? 'required' : flag === '--br-auto' ? 'auto' : 'off';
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
      if (seenSingle.has(flag)) throw new Error(`参数 ${flag} 重复指定`);
      seenSingle.set(flag, true);
      if (flag === '--json-out') opts.jsonOut = value;
      else if (flag === '--expect-file') opts.expectFile = value;
      else if (flag === '--abi') {
        if (value !== '1' && value !== '2' && value !== '3' && value !== '4' && value !== '5') {
          throw new Error(`--abi 必须是 1、2、3、4 或 5：${value}`);
        }
        opts.abi = Number(value);
      }
      else if (flag === '--br-mode') {
        if (brModeExplicit) throw new Error('--br-mode / --br-required / --br-auto / --br-off 互斥，只能指定一个');
        if (!['auto', 'required', 'off'].includes(value)) {
          throw new Error(`--br-mode 必须是 auto|required|off：${value}`);
        }
        brModeExplicit = true;
        opts.brMode = value;
      }
      continue;
    }
    if (opts.input !== null) throw new Error(`位置参数只能指定一个 wasm 输入：${arg}`);
    opts.input = arg;
  }
  return opts;
}

function isUnderDir(childAbs, dirAbs) {
  const rel = path.relative(dirAbs, childAbs);
  return rel === '' || (!rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function samePathWindowsSafe(a, b) {
  return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
}

function isReportsPath(absPath) {
  // path.relative preserves the caller's casing, so on win32 (case-
  // insensitive NTFS) REPORTS/ variants would evade a case-sensitive
  // prefix check while still resolving to the same directory (M370).
  const folded = process.platform === 'win32' ? (p) => path.resolve(p).toLowerCase() : (p) => path.resolve(p);
  return isUnderDir(folded(absPath), folded(path.join(AUDIT_DIR, 'reports')));
}

function shortLabel(absPath) {
  return path.basename(absPath);
}

function readRequiredFile(absPath, what) {
  if (!fs.existsSync(absPath)) throw new Error(`${what} 不存在：${absPath}`);
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) throw new Error(`${what} 不是普通文件：${absPath}`);
  return fs.readFileSync(absPath);
}

export async function runGateFile({
  inputPath,
  abi = 1,
  brMode = 'auto',
  expectFilePath = null,
  jsonOutPath = null,
  probeAbi = false,
  allowReportsWrite = false,
} = {}) {
  if (typeof inputPath !== 'string' || inputPath.length === 0) {
    throw new Error('位置参数 <core.wasm> 必填');
  }
  if (abi !== 1 && abi !== 2 && abi !== 3 && abi !== 4 && abi !== 5) {
    throw new Error(`abi 必须是 1、2、3、4 或 5：${String(abi)}`);
  }
  if (!['auto', 'required', 'off'].includes(brMode)) {
    throw new Error(`brMode 必须是 auto|required|off：${String(brMode)}`);
  }
  const inputAbs = path.resolve(inputPath);
  if (!inputAbs.toLowerCase().endsWith('.wasm')) {
    throw new Error(`输入文件必须以 .wasm 结尾：${inputAbs}`);
  }
  const wasmBytes = readRequiredFile(inputAbs, '输入 wasm');

  const twinAbs = `${inputAbs}.br`;
  let brBytes;
  if (brMode !== 'off' && fs.existsSync(twinAbs)) {
    brBytes = readRequiredFile(twinAbs, 'brotli twin');
  }

  let expected;
  let expectAbs = null;
  if (expectFilePath !== null && expectFilePath !== undefined) {
    expectAbs = path.resolve(expectFilePath);
    const raw = readRequiredFile(expectAbs, '--expect-file');
    let doc;
    try {
      doc = JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      throw new Error(`--expect-file 不是合法 JSON（${expectAbs}）：${err.message}`);
    }
    expected = parseExpectFileDocument(doc, '--expect-file');
  }

  let jsonOutAbs = null;
  if (jsonOutPath !== null && jsonOutPath !== undefined) {
    jsonOutAbs = path.resolve(jsonOutPath);
    if (!allowReportsWrite && isReportsPath(jsonOutAbs)) {
      throw new Error(`--json-out 不得指向 reports/（离线门报告请写 out/ 或临时目录）：${jsonOutAbs}`);
    }
    for (const protectedPath of [inputAbs, twinAbs, expectAbs].filter(Boolean)) {
      if (samePathWindowsSafe(jsonOutAbs, protectedPath)) {
        throw new Error(`--json-out 不得覆盖输入/twin/expect 文件：${jsonOutAbs}`);
      }
    }
  }

  const report = await evaluateCoreGate(wasmBytes, {
    ...(expected ? { expected } : {}),
    abi,
    inputLabel: shortLabel(inputAbs),
    brMode,
    brBytes,
    brLabel: shortLabel(twinAbs),
    probeAbi,
  });

  if (jsonOutAbs) {
    fs.mkdirSync(path.dirname(jsonOutAbs), { recursive: true });
    const tmpPath = `${jsonOutAbs}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      fs.renameSync(tmpPath, jsonOutAbs);
    } catch (err) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
      throw new Error(`写入 JSON 报告失败 ${jsonOutAbs}：${err.message}`);
    }
  }
  return { report, jsonOutAbs };
}

export async function runCli(argv = process.argv.slice(2), streams = {}) {
  const stdout = streams.stdout || process.stdout;
  const stderr = streams.stderr || process.stderr;
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    stderr.write(`[air-core-gate] 参数错误：${err.message}\n`);
    stderr.write(`${usageText()}\n`);
    return EXIT_STRUCTURAL_ERROR;
  }
  if (opts.help) {
    stdout.write(`${usageText()}\n`);
    return EXIT_PASS;
  }
  if (opts.input === null) {
    stderr.write('[air-core-gate] 参数错误：缺少位置参数 <core.wasm>\n');
    stderr.write(`${usageText()}\n`);
    return EXIT_STRUCTURAL_ERROR;
  }
  try {
    const { report, jsonOutAbs } = await runGateFile({
      inputPath: opts.input,
      abi: opts.abi,
      brMode: opts.brMode,
      expectFilePath: opts.expectFile,
      jsonOutPath: opts.jsonOut,
      probeAbi: opts.probeAbi,
      allowReportsWrite: opts.allowReportsWrite,
    });
    stdout.write(`${formatReport(report)}\n`);
    if (jsonOutAbs) stdout.write(`[air-core-gate] report: ${jsonOutAbs}\n`);
    return report.pass ? EXIT_PASS : EXIT_GATE_FAIL;
  } catch (err) {
    stderr.write(`[air-core-gate] STRUCTURAL/INPUT ERROR: ${err.message}\n`);
    return EXIT_STRUCTURAL_ERROR;
  }
}

function isInvokedAsMainModule() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const invokedPath = path.resolve(process.argv[1]);
    if (invokedPath === selfPath) return true;
    const a = fs.realpathSync(invokedPath);
    const b = fs.realpathSync(selfPath);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isInvokedAsMainModule()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
