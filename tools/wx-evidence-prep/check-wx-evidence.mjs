#!/usr/bin/env node
// CLI：跑 wx API 面枚举 + 桩完整性审计 + 9 款游戏胶囊避让静态审计，
// 输出 audit/reports/wx-evidence-prep/wx-evidence-checklist.json + .md。
//
// 用法（在 audit/ 下）：
//   node tools/wx-evidence-prep/check-wx-evidence.mjs [--out <目录>] [--games-root <目录>]
// 默认 --out = reports/wx-evidence-prep（相对 audit 根），--games-root 取
// AUDIT_GAMES_ROOT 环境变量，其次同级 ../games，再次主检出 games（见 resolveGamesRoot）。
// 退出码：0 = 报告生成成功（离线准备完成，真机待验项如实保留在报告内）；
//         2 = 参数/路径不可恢复错误。
// 本工具不启动微信开发者工具、不开真机、不修改 games/**、不手改报告数字。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { enumerateWxApiSurface, auditWxStubCompleteness } from './wx-env-audit.mjs';
import { auditGameCapsuleOverlap } from './capsule-audit.mjs';
import {
  buildEvidenceChecklist,
  formatEvidenceChecklistMarkdown,
  describeGamesRootLabel,
} from './evidence-report.mjs';

export const EXIT_OK = 0;
export const EXIT_USAGE_ERROR = 2;

const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TOOL_DIR, '../..');

export const GAME_IDS = Object.freeze([
  'boxhead',
  'brick-breaker',
  'clash-royale',
  'crossy-road',
  'flippy-knife',
  'fruit-ninja',
  'metro-dash',
  'random-dice',
  'sheep-sheep',
]);

const VALUE_FLAGS = new Set(['--out', '--games-root']);

export function parseCheckWxEvidenceArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError('argv 必须是字符串数组');
  const options = { out: null, gamesRoot: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') throw new TypeError(`CLI 参数必须是字符串：${String(arg)}`);
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    const eqIndex = arg.indexOf('=');
    const flag = eqIndex > 0 && arg.startsWith('--') ? arg.slice(0, eqIndex) : arg;
    if (!VALUE_FLAGS.has(flag)) {
      throw new Error(`未知参数：${arg}（硬门阈值与退出码不可通过 CLI 绕过）`);
    }
    let value;
    if (eqIndex > 0 && arg.startsWith('--')) value = arg.slice(eqIndex + 1);
    else {
      value = argv[i + 1];
      i += 1;
    }
    if (typeof value !== 'string' || value.length === 0 || (value.startsWith('--') && value !== '--')) {
      throw new Error(`参数 ${flag} 缺少有效取值`);
    }
    if (flag === '--out') options.out = value;
    else if (flag === '--games-root') options.gamesRoot = value;
  }
  return options;
}

export function usageText() {
  return [
    'Usage:',
    '  node tools/wx-evidence-prep/check-wx-evidence.mjs [--out <目录>] [--games-root <目录>]',
    '',
    'Defaults:',
    '  --out         reports/wx-evidence-prep （相对 audit 根）',
    '  --games-root  AUDIT_GAMES_ROOT 环境变量，其次同级 ../games（主检出），其次默认同级 ../games',
    '',
    'Outputs:',
    '  wx-evidence-checklist.json + wx-evidence-checklist.md（由工具生成，禁止手改）',
    '',
    'Exit codes:',
    '  0  报告生成成功（L3/L4 待验项写入报告内，不冒称通过）',
    '  2  参数/路径错误',
  ].join('\n');
}

/** 解析游戏根：CLI --games-root > AUDIT_GAMES_ROOT > 同级 ../games。
 *  返回 { dir, source }；dir 为绝对路径（不存在时由调用方标 pending）。 */
export function resolveGamesRoot(explicit, env = process.env) {
  if (explicit && String(explicit).trim()) {
    return { dir: path.resolve(String(explicit)), source: 'cli' };
  }
  if (env && env.AUDIT_GAMES_ROOT && String(env.AUDIT_GAMES_ROOT).trim()) {
    return { dir: path.resolve(String(env.AUDIT_GAMES_ROOT)), source: 'env AUDIT_GAMES_ROOT' };
  }
  const sibling = path.resolve(AUDIT_ROOT, '../games');
  return { dir: sibling, source: 'sibling ../games' };
}

export function buildReport({ gamesRoot, gamesRootSource, generatedAt } = {}) {
  const roots = [
    { label: 'audit/src', dir: path.join(AUDIT_ROOT, 'src') },
    { label: 'audit/crates', dir: path.join(AUDIT_ROOT, 'crates') },
  ];
  const enumeration = enumerateWxApiSurface(roots);
  const completeness = auditWxStubCompleteness(enumeration);

  const capsuleAudits = GAME_IDS.map((gameId) => {
    const siteDir = path.join(gamesRoot, gameId, 'site');
    return auditGameCapsuleOverlap(gameId, siteDir);
  });

  return buildEvidenceChecklist({
    enumeration,
    completeness,
    capsuleAudits,
    gamesRootLabel: describeGamesRootLabel(gamesRoot, AUDIT_ROOT),
    generatedAt: generatedAt || new Date().toISOString(),
  });
}

function writeReportFiles(outDirAbs, report) {
  fs.mkdirSync(outDirAbs, { recursive: true });
  const jsonPath = path.join(outDirAbs, 'wx-evidence-checklist.json');
  const mdPath = path.join(outDirAbs, 'wx-evidence-checklist.md');
  const jsonText = `${JSON.stringify(report, null, 2)}\n`;
  const mdText = formatEvidenceChecklistMarkdown(report);
  const writeAtomic = (target, text) => {
    const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmp, text, 'utf8');
      fs.renameSync(tmp, target);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw err;
    }
  };
  writeAtomic(jsonPath, jsonText);
  writeAtomic(mdPath, mdText.endsWith('\n') ? mdText : `${mdText}\n`);
  return { jsonPath, mdPath };
}

export function runCli(argv = process.argv.slice(2), streams = {}) {
  const stdout = streams.stdout || process.stdout;
  const stderr = streams.stderr || process.stderr;

  let opts;
  try {
    opts = parseCheckWxEvidenceArgs(argv);
  } catch (err) {
    stderr.write(`[wx-evidence-prep] 参数错误：${err.message}\n${usageText()}\n`);
    return EXIT_USAGE_ERROR;
  }
  if (opts.help) {
    stdout.write(`${usageText()}\n`);
    return EXIT_OK;
  }

  try {
    const { dir: gamesRoot, source: gamesRootSource } = resolveGamesRoot(opts.gamesRoot);
    const outDirAbs = opts.out ? path.resolve(opts.out) : path.join(AUDIT_ROOT, 'reports', 'wx-evidence-prep');
    const report = buildReport({ gamesRoot, gamesRootSource });
    const { jsonPath, mdPath } = writeReportFiles(outDirAbs, report);

    stdout.write(`[wx-evidence-prep] evidence gaps=${report.counts.evidenceGapItems} (L4 pending=${report.counts.realDevicePendingItems}, L3 pending=${report.counts.simulatorPendingItems})\n`);
    stdout.write(`[wx-evidence-prep] wx API entries=${report.counts.apiEntries} callSites=${report.counts.callSites} stubMissing=${report.counts.stubMissingCount} stubAssignments=${report.wxApiAudit.stubAssignmentCount}\n`);
    stdout.write(`[wx-evidence-prep] capsule candidates=${report.counts.capsuleCandidateCount} pendingGames=${report.counts.capsulePendingGames} gamesRoot=${gamesRoot} (${gamesRootSource})\n`);
    stdout.write(`[wx-evidence-prep] wrote JSON: ${jsonPath}\n`);
    stdout.write(`[wx-evidence-prep] wrote MD  : ${mdPath}\n`);
    stdout.write('[wx-evidence-prep] L1 离线准备完成：L3/L4 待验项见报告，不含任何真机数字、不冒称通过。\n');
    return EXIT_OK;
  } catch (err) {
    stderr.write(`[wx-evidence-prep] ERROR: ${err && err.message ? err.message : String(err)}\n`);
    return EXIT_USAGE_ERROR;
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invokedPath && invokedPath === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = runCli(process.argv.slice(2));
}
