#!/usr/bin/env node
// Dry, read-only M1 formal gate report evaluator CLI (docs/06 §2.3/§8 M1).
// Pure Node: never launches a browser and never writes files.
// Exit codes: 0 = formal PASS (or --schema-only ok), 1 = REJECT, 2 = usage/IO/parse error.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateM1FormalGateReport,
  renderM1FormalVerdictMarkdown,
} from './formal-gate-evaluator.mjs';
import { validateM1ReportSchema } from './formal-gate-schema.mjs';

export const USAGE = `usage: node tools/m1/evaluate-formal-gate-report.mjs --report <path|-> [--json|--markdown] [--schema-only] [--dry-run]

纯 Node 只读 dry evaluator（不启动浏览器、不写任何报告文件）：
  --report <path|->   待裁决 M1 正式门报告 JSON（- 表示 stdin）
  --json              输出 JSON 裁决（默认）
  --markdown          输出 Markdown 摘要
  --schema-only       只做报告 schema 校验并输出结果
  --dry-run           显式声明只读模式（默认行为，无副作用）
  --help, -h          显示本帮助`;

export function parseArgs(argv) {
  const args = { reportPath: null, format: 'json', schemaOnly: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--report' || token === '-r') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error('--report requires a value');
      args.reportPath = value;
      i += 1;
    } else if (token === '--json') {
      args.format = 'json';
    } else if (token === '--markdown') {
      args.format = 'markdown';
    } else if (token === '--schema-only') {
      args.schemaOnly = true;
    } else if (token === '--dry-run') {
      // Read-only is the only supported mode; kept as an explicit no-op for scripts.
    } else if (token === '--help' || token === '-h') {
      args.help = true;
    } else {
      throw new Error(`unknown argument ${token}`);
    }
  }
  if (!args.help && !args.reportPath) throw new Error('missing --report <path|->');
  return args;
}

export function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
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
  let raw;
  try {
    raw = args.reportPath === '-' ? readStdin() : fs.readFileSync(path.resolve(args.reportPath), 'utf8');
  } catch (error) {
    stderr.write(`error: cannot read report ${args.reportPath}: ${error.message}\n`);
    return 2;
  }
  let report;
  try {
    report = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch (error) {
    stderr.write(`error: invalid JSON in ${args.reportPath}: ${error.message}\n`);
    return 2;
  }

  if (args.schemaOnly) {
    const schema = validateM1ReportSchema(report);
    stdout.write(`${JSON.stringify({ mode: 'schema-only', schema }, null, 2)}\n`);
    return schema.ok ? 0 : 1;
  }

  const verdict = evaluateM1FormalGateReport(report);
  if (args.format === 'markdown') {
    stdout.write(renderM1FormalVerdictMarkdown(verdict));
  } else {
    stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
  }
  return verdict.formalPass ? 0 : 1;
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  process.exitCode = runCli(process.argv.slice(2));
}
