#!/usr/bin/env node
// NODE-ONLY pure Node CLI for M78 mountIR own Rust kernel + FontShaper integration check.
// Never launches a browser or Playwright. Uses WebAssembly.instantiate on:
//   - audit/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm (own layout kernel, committed)
//   - audit/crates/audit-font-shaper/dist/audit_font_shaper.wasm     (own font shaper, committed)
//   - system font (C:/Windows/Fonts/arial.ttf etc., read from OS only — never copied/committed)
//   - optional read-only baseline layout_kernel.wasm via --baseline-root or AUDIT_TYPORA_ROOT
//
// Usage:
//   node tools/mountir/run-own-kernel-check.mjs                      # prints summary JSON to stdout
//   node tools/mountir/run-own-kernel-check.mjs --out <dir-or-file>   # also writes JSON to --out (never writes reports/)
//   node tools/mountir/run-own-kernel-check.mjs --baseline-root D:/Projects2027/lowpoly-game/typora-wt-audit

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runOwnKernelSummary } from './own-kernel-summary.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function parseOwnKernelArgs(argv) {
  const args = { out: '', baselineRoot: process.env.AUDIT_TYPORA_ROOT || '', fontPath: '', seed: 20261224, forceSynthetic: false, pretty: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out') args.out = path.resolve(argv[++i]);
    else if (a === '--baseline-root') args.baselineRoot = argv[++i];
    else if (a === '--font') args.fontPath = argv[++i];
    else if (a === '--seed') args.seed = Number.parseInt(argv[++i], 10);
    else if (a === '--synthetic') args.forceSynthetic = true;
    else if (a === '--pretty') args.pretty = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

function resolveOutFile(outPath) {
  if (!outPath) return null;
  // Refuse to overwrite committed reports/ files by default.
  const reportsDir = path.resolve(__dirname, '..', '..', 'reports');
  const relToReports = path.relative(reportsDir, outPath);
  if (!relToReports.startsWith('..') && !path.isAbsolute(relToReports)) {
    throw new Error(`refusing --out inside committed reports/ directory: ${outPath}`);
  }
  if (fs.existsSync(outPath) && fs.statSync(outPath).isDirectory()) {
    return path.join(outPath, 'mountir-own-kernel-summary.json');
  }
  if (!outPath.toLowerCase().endsWith('.json')) {
    return path.join(outPath, 'mountir-own-kernel-summary.json');
  }
  return outPath;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseOwnKernelArgs(argv);
  if (args.help) {
    process.stdout.write('Usage: node tools/mountir/run-own-kernel-check.mjs [--out <dir|file.json>] [--baseline-root <typora-wt-audit>] [--font <ttf/ttc>] [--seed <n>] [--synthetic] [--pretty]\n');
    return 0;
  }
  const summary = await runOwnKernelSummary({
    baselineRoot: args.baselineRoot,
    fontPath: args.fontPath,
    seed: args.seed,
    forceSynthetic: args.forceSynthetic,
  });
  summary.outFile = resolveOutFile(args.out);
  const json = `${JSON.stringify(summary, null, args.pretty ? 2 : 2)}\n`;
  if (summary.outFile) {
    fs.mkdirSync(path.dirname(summary.outFile), { recursive: true });
    fs.writeFileSync(summary.outFile, json, 'utf8');
  }
  process.stdout.write(json);
  return summary.pass ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`run-own-kernel-check failed: ${err && err.stack ? err.stack : String(err)}\n`);
    process.exitCode = 1;
  });
}
