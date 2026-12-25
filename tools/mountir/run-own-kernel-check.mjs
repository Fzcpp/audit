#!/usr/bin/env node
// NODE-ONLY pure Node CLI for M78 mountIR own Rust kernel + FontShaper integration check,
// extended by M211 with the end-to-end assembly verification (AIR1 template load -> instance SoA ->
// slot patch -> own-kernel boxes vs Clean Full / baseline LK2, M95 SoA render bridge + M98 fragment
// pipeline, dispose session-count fallback and honest invalid-input rejection). Pure Node WebAssembly
// only: never launches a browser and never claims browser windowValid or formal M1 milestone gates.
// Uses WebAssembly.instantiate on:
//   - audit/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm (own layout kernel, committed)
//   - audit/crates/audit-font-shaper/dist/audit_font_shaper.wasm     (own font shaper, committed)
//   - system font (C:/Windows/Fonts/arial.ttf etc., read from OS only — never copied/committed)
//   - optional read-only baseline layout_kernel.wasm via --baseline-root or AUDIT_TYPORA_ROOT
//   - committed compiled-IR fixture reports/compiled-ir/bin/clash-royale.air1 (AIR1 template source)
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

function requireArgValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function parseOwnKernelArgs(argv) {
  const args = { out: '', baselineRoot: process.env.AUDIT_TYPORA_ROOT || '', fontPath: '', seed: 20261224, forceSynthetic: false, pretty: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out') { args.out = path.resolve(requireArgValue(argv, i, '--out')); i += 1; }
    else if (a === '--baseline-root') { args.baselineRoot = requireArgValue(argv, i, '--baseline-root'); i += 1; }
    else if (a === '--font') { args.fontPath = requireArgValue(argv, i, '--font'); i += 1; }
    else if (a === '--seed') {
      const raw = requireArgValue(argv, i, '--seed');
      if (!/^-?\d+$/.test(raw)) throw new Error(`--seed requires an integer, got: ${raw}`);
      args.seed = Number.parseInt(raw, 10);
      i += 1;
    }
    else if (a === '--synthetic') args.forceSynthetic = true;
    else if (a === '--pretty') args.pretty = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

function realpathForGuard(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    // Target may not exist yet; resolve the nearest existing ancestor, then re-append the tail.
    let current = p;
    const tail = [];
    for (;;) {
      try {
        return path.join(fs.realpathSync(current), ...tail);
      } catch {
        const parent = path.dirname(current);
        if (parent === current) return path.resolve(p);
        tail.unshift(path.basename(current));
        current = parent;
      }
    }
  }
}

export function resolveOutFile(outPath) {
  if (!outPath) return null;
  // Refuse to overwrite committed reports/ files by default. Compare realpaths (with a
  // case-fold on Windows) so junction/symlink aliases into reports/ cannot bypass the guard.
  const resolvedOut = path.resolve(outPath);
  const reportsDir = path.resolve(__dirname, '..', '..', 'reports');
  const realReports = realpathForGuard(reportsDir);
  const realOut = realpathForGuard(resolvedOut);
  const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const relToReports = path.relative(fold(realReports), fold(realOut));
  if (relToReports === '' || (!relToReports.startsWith('..') && !path.isAbsolute(relToReports))) {
    throw new Error(`refusing --out inside committed reports/ directory: ${outPath}`);
  }
  if (fs.existsSync(resolvedOut) && fs.statSync(resolvedOut).isDirectory()) {
    return path.join(resolvedOut, 'mountir-own-kernel-summary.json');
  }
  if (!resolvedOut.toLowerCase().endsWith('.json')) {
    return path.join(resolvedOut, 'mountir-own-kernel-summary.json');
  }
  return resolvedOut;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseOwnKernelArgs(argv);
  if (args.help) {
    process.stdout.write('Usage: node tools/mountir/run-own-kernel-check.mjs [--out <dir|file.json>] [--baseline-root <typora-wt-audit>] [--font <ttf/ttc>] [--seed <n>] [--synthetic] [--pretty]\n');
    return 0;
  }
  const outFile = resolveOutFile(args.out);
  const summary = await runOwnKernelSummary({
    baselineRoot: args.baselineRoot,
    fontPath: args.fontPath,
    seed: args.seed,
    forceSynthetic: args.forceSynthetic,
  });
  summary.outFile = outFile;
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
