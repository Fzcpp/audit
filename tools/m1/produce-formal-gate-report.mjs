#!/usr/bin/env node
// M1 formal gate report producer CLI (docs/06 §2.3/§8 M1).
// Pure Node: reads JSON inputs, emits audit-m1-formal-gate-report/1 and runs the
// existing M219 evaluator. Never launches a browser.
// Exit codes: 0 = report produced and formal PASS, 1 = report produced but
// evaluator REJECTs it, 2 = usage / IO / parse / producer validation error /
// refused reports write (no output is written on exit 2).
//
// Fail-closed write policy: writing output or verdict under any `reports/`
// directory is refused unless `--allow-reports-write` is passed explicitly.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { produceM1FormalGateReport } from './formal-gate-producer.mjs';
import { renderM1FormalVerdictMarkdown } from './formal-gate-evaluator.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));

export const USAGE = `usage: node tools/m1/produce-formal-gate-report.mjs --outer-meta <path|-> --bundle <path|-> [options]

纯 Node M1 正式门报告生产者（不启动浏览器）：
  --outer-meta <path|->          干净窗 outerMeta 原始元数据 JSON（必需）
  --bundle <path|->              audit-m1-measurement-bundle/1 测量 bundle JSON（必需）
  --environment <path>           伴随环境 JSON（可选；与 bundle.environment 同时提供时必须一致）
  --evidence-layers <path>       伴随证据分层 JSON（可选；与 bundle.evidenceLayers 同时提供时必须一致）
  --disclosure <path>            伴随披露 JSON（可选；与 bundle.disclosure 同时提供时必须一致）
  --generated-at <iso>           报告 generatedAt（默认当前时间）
  --out <path|->                 输出 audit-m1-formal-gate-report/1 JSON（默认 - 写到 stdout）
  --verdict-out <path|->         额外输出 evaluator 裁决（JSON 或 Markdown）
  --verdict-format json|markdown 裁决输出格式（默认 json）
  --allow-reports-write          显式允许写入 reports/ 目录（默认拒绝）
  --help, -h                     显示本帮助

退出码：0=报告产出且正式门 PASS；1=报告产出但 evaluator REJECT；2=用法/IO/校验失败或拒绝写 reports/。
默认拒绝写 reports/：未传 --allow-reports-write 时任何落在 reports/ 下的 --out / --verdict-out 均被拒绝且不落盘。`;

function takeValue(token, next) {
  if (next === undefined || next.startsWith('--')) throw new Error(`${token} requires a value`);
  return next;
}

export function parseArgs(argv) {
  const args = {
    outerMetaPath: null,
    bundlePath: null,
    environmentPath: null,
    evidenceLayersPath: null,
    disclosurePath: null,
    generatedAt: null,
    outPath: null,
    verdictOutPath: null,
    verdictFormat: 'json',
    allowReportsWrite: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--outer-meta') {
      args.outerMetaPath = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--bundle') {
      args.bundlePath = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--environment') {
      args.environmentPath = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--evidence-layers') {
      args.evidenceLayersPath = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--disclosure') {
      args.disclosurePath = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--generated-at') {
      args.generatedAt = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--out') {
      args.outPath = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--verdict-out') {
      args.verdictOutPath = takeValue(token, argv[i + 1]);
      i += 1;
    } else if (token === '--verdict-format') {
      const value = takeValue(token, argv[i + 1]);
      if (value !== 'json' && value !== 'markdown') throw new Error('--verdict-format must be json or markdown');
      args.verdictFormat = value;
      i += 1;
    } else if (token === '--allow-reports-write') {
      args.allowReportsWrite = true;
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`unknown argument ${token}`);
    }
  }
  if (!args.help) {
    if (!args.outerMetaPath) throw new Error('missing --outer-meta <path|->');
    if (!args.bundlePath) throw new Error('missing --bundle <path|->');
  }
  return args;
}

function isInsideDir(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function hasReportsSegment(resolvedPath) {
  return resolvedPath
    .split(/[\\/]+/)
    .some((segment) => segment.toLowerCase() === 'reports');
}

export function checkWritableTarget(targetPath, { cwd = process.cwd(), label = '--out', inputPaths = [], allowReportsWrite = false } = {}) {
  const resolved = path.resolve(cwd, targetPath);
  const reportsDir = path.resolve(AUDIT_DIR, 'reports');
  if (!allowReportsWrite && (isInsideDir(reportsDir, resolved) || hasReportsSegment(resolved))) {
    return {
      ok: false,
      code: 'reports-write-refused',
      resolved,
      message: `refusing to write ${label} into reports/ by default (${resolved}); pass --allow-reports-write to opt in explicitly`,
    };
  }
  for (const inputPath of inputPaths) {
    if (!inputPath || inputPath === '-') continue;
    if (path.resolve(cwd, inputPath) === resolved) {
      return {
        ok: false,
        code: 'input-overwrite-refused',
        resolved,
        message: `refusing to overwrite input file with ${label} (${resolved})`,
      };
    }
  }
  return { ok: true, resolved, message: '' };
}

function writeTextTarget(resolvedPath, content) {
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  fs.writeFileSync(resolvedPath, content, 'utf8');
}

export function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();
  const readStdin = io.readStdin || (() => fs.readFileSync(0, 'utf8'));

  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    stderr.write(`error: ${error.message}\n${USAGE}\n`);
    return 2;
  }
  if (args.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }

  const outTarget = args.outPath === null ? '-' : args.outPath;
  if (outTarget === '-' && args.verdictOutPath === '-') {
    stderr.write('error: --out - 与 --verdict-out - 不能同时输出到 stdout\n');
    return 2;
  }

  const inputPaths = [
    args.outerMetaPath,
    args.bundlePath,
    args.environmentPath,
    args.evidenceLayersPath,
    args.disclosurePath,
  ].filter((p) => p !== null);
  if (inputPaths.filter((p) => p === '-').length > 1) {
    stderr.write('error: 最多只有一个输入可以来自 stdin (-)\n');
    return 2;
  }

  let stdinCache = null;
  const readJson = (inputPath, label) => {
    let raw;
    if (inputPath === '-') {
      if (stdinCache === null) stdinCache = readStdin();
      raw = stdinCache;
    } else {
      raw = fs.readFileSync(path.resolve(cwd, inputPath), 'utf8');
    }
    try {
      return JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (error) {
      throw new Error(`invalid JSON in ${label} ${inputPath}: ${error.message}`);
    }
  };

  const input = {};
  try {
    input.outerMeta = readJson(args.outerMetaPath, 'outer-meta');
    input.bundle = readJson(args.bundlePath, 'bundle');
    if (args.environmentPath !== null) input.environment = readJson(args.environmentPath, 'environment');
    if (args.evidenceLayersPath !== null) input.evidenceLayers = readJson(args.evidenceLayersPath, 'evidence-layers');
    if (args.disclosurePath !== null) input.disclosure = readJson(args.disclosurePath, 'disclosure');
  } catch (error) {
    stderr.write(`error: cannot read input: ${error.message}\n`);
    return 2;
  }
  if (args.generatedAt !== null) input.generatedAt = args.generatedAt;

  const result = produceM1FormalGateReport(input);
  if (!result.ok) {
    stderr.write(`error: M1 formal report producer rejected input (${result.errors.length} issue(s)); no report emitted\n`);
    stderr.write(`${JSON.stringify({ ok: false, errors: result.errors }, null, 2)}\n`);
    return 2;
  }

  // Validate every output target before writing anything.
  let outResolved = null;
  if (outTarget !== '-') {
    const guard = checkWritableTarget(outTarget, {
      cwd,
      label: '--out',
      inputPaths,
      allowReportsWrite: args.allowReportsWrite,
    });
    if (!guard.ok) {
      stderr.write(`error: ${guard.message}\n`);
      return 2;
    }
    outResolved = guard.resolved;
  }
  let verdictResolved = null;
  if (args.verdictOutPath !== null && args.verdictOutPath !== '-') {
    const guard = checkWritableTarget(args.verdictOutPath, {
      cwd,
      label: '--verdict-out',
      inputPaths,
      allowReportsWrite: args.allowReportsWrite,
    });
    if (!guard.ok) {
      stderr.write(`error: ${guard.message}\n`);
      return 2;
    }
    verdictResolved = guard.resolved;
  }
  if (outResolved !== null && verdictResolved !== null && outResolved === verdictResolved) {
    stderr.write('error: --out 与 --verdict-out 指向同一文件\n');
    return 2;
  }

  const reportJson = `${JSON.stringify(result.report, null, 2)}\n`;
  const verdictText = args.verdictFormat === 'markdown'
    ? renderM1FormalVerdictMarkdown(result.verdict)
    : `${JSON.stringify(result.verdict, null, 2)}\n`;

  try {
    if (outTarget === '-') stdout.write(reportJson);
    else writeTextTarget(outResolved, reportJson);
    if (args.verdictOutPath === '-') stdout.write(verdictText);
    else if (verdictResolved !== null) writeTextTarget(verdictResolved, verdictText);
  } catch (error) {
    stderr.write(`error: cannot write output: ${error.message}\n`);
    return 2;
  }

  const verdict = result.verdict;
  const rejected = verdict.rejectedReasons.map((reason) => reason.code).join(',') || 'none';
  stderr.write(`verdict: formalPass=${verdict.formalPass === true} gates=${verdict.summary.passedCount}/${verdict.summary.totalCount} rejected=${rejected}\n`);

  return result.verdict.formalPass ? 0 : 1;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  process.exitCode = runCli(process.argv.slice(2));
}
