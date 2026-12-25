#!/usr/bin/env node
// CLI：跑 wx API 面枚举 + 桩完整性审计 + 9 款游戏胶囊避让静态审计，
// 输出 audit/reports/wx-evidence-prep/wx-evidence-checklist.json + .md。
//
// 用法（在 audit/ 下）：
//   node tools/wx-evidence-prep/check-wx-evidence.mjs [--out <目录>] [--games-root <目录>] [--real-collection-dir <目录>]
// 默认 --out = reports/wx-evidence-prep（相对 audit 根），--games-root 取
// AUDIT_GAMES_ROOT 环境变量，其次同级 ../games，再次主检出 games（见 resolveGamesRoot）。
// --real-collection-dir 指向真微信合集工程（如 minigame-1）时，额外对该目录跑一次
// wx-package-gate 静态字节门并把读数记入报告 realCollectionStaticGate 字段
// （恒标 L1-static-bytes，不冒充 L3/L4）；未指定时记 status='not-provided'，不伪造字节。
// 退出码：0 = 报告生成成功（离线准备完成，真机待验项如实保留在报告内）；
//         2 = 参数/路径不可恢复错误。
// 本工具不启动微信开发者工具、不开真机、不修改 games/**、不手改报告数字。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { DEFAULT_LIMITS, evaluateWxPackageSizes, inspectWxPackageDir } from '../wx-package-gate/package-gate.mjs';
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
export const EXTRA_TOOL_PAGE_IDS = Object.freeze(['switch-lab']);

const VALUE_FLAGS = new Set(['--out', '--games-root', '--real-collection-dir']);

export function parseCheckWxEvidenceArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError('argv 必须是字符串数组');
  const options = { out: null, gamesRoot: null, realCollectionDir: null, help: false };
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
    const targetKey = flag === '--out' ? 'out' : flag === '--games-root' ? 'gamesRoot' : 'realCollectionDir';
    if (options[targetKey] !== null) {
      throw new Error(`参数 ${flag} 重复指定，拒绝后者覆盖前者`);
    }
    if (flag === '--out') options.out = value;
    else if (flag === '--games-root') options.gamesRoot = value;
    else if (flag === '--real-collection-dir') options.realCollectionDir = value;
  }
  return options;
}

export function usageText() {
  return [
    'Usage:',
    '  node tools/wx-evidence-prep/check-wx-evidence.mjs [--out <目录>] [--games-root <目录>] [--real-collection-dir <目录>]',
    '',
    'Defaults:',
    '  --out         reports/wx-evidence-prep （相对 audit 根）',
    '  --games-root  AUDIT_GAMES_ROOT 环境变量，其次同级 ../games；当 Tower worktree 下 ../games 无产物时回退 git-common-dir 主检出 games（只读）',
    '  --real-collection-dir  真微信合集工程目录（如 minigame-1，只读）；指定时额外跑静态字节门并记入 realCollectionStaticGate（恒标 L1-static-bytes），未指定记 not-provided 不伪造字节',
    '',
    'Outputs:',
    '  wx-evidence-checklist.json + wx-evidence-checklist.md（由工具生成，禁止手改）',
    '',
    'Exit codes:',
    '  0  报告生成成功（L3/L4 待验项写入报告内，不冒称通过）',
    '  2  参数/路径错误',
  ].join('\n');
}

function hasAnyGameSiteArtifact(gamesDir) {
  if (!gamesDir || !fs.existsSync(gamesDir)) return false;
  const probe = [...GAME_IDS, ...EXTRA_TOOL_PAGE_IDS];
  return probe.some((id) => fs.existsSync(path.join(gamesDir, id, 'site')));
}

function resolveMainCheckoutGamesDir() {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (commonDir) return path.resolve(path.dirname(commonDir), 'games');
  } catch { /* non-git environment */ }
  return null;
}

/** 纯函数：按显式优先级与产物存在性选择游戏根（便于无文件系统副作用单测）。
 *  CLI --games-root > AUDIT_GAMES_ROOT > sibling ../games（有产物时优先）>
 *  git-common-dir 主检出 games（sibling 无产物而主检出有产物时回退，标 fallback source）。 */
export function pickGamesRoot({
  explicit, envDir, siblingDir, mainCheckoutDir,
  siblingHasArtifacts = false, mainCheckoutHasArtifacts = false,
}) {
  if (explicit && String(explicit).trim()) {
    return { dir: path.resolve(String(explicit)), source: 'cli' };
  }
  if (envDir && String(envDir).trim()) {
    return { dir: path.resolve(String(envDir)), source: 'env AUDIT_GAMES_ROOT' };
  }
  if (siblingDir && (siblingHasArtifacts || !mainCheckoutHasArtifacts)) {
    return { dir: path.resolve(String(siblingDir)), source: 'sibling ../games' };
  }
  if (mainCheckoutDir && mainCheckoutHasArtifacts) {
    return { dir: path.resolve(String(mainCheckoutDir)), source: 'git-common-dir main-checkout games (fallback: worktree sibling ../games has no site artifacts)' };
  }
  return { dir: siblingDir ? path.resolve(String(siblingDir)) : null, source: 'sibling ../games' };
}

/** 解析游戏根：CLI --games-root > AUDIT_GAMES_ROOT > 同级 ../games（无产物时回退主检出 games）。
 *  返回 { dir, source }；dir 为绝对路径（不存在时由调用方标 pending）。 */
export function resolveGamesRoot(explicit, env = process.env) {
  const siblingDir = path.resolve(AUDIT_ROOT, '../games');
  const mainCheckoutDir = resolveMainCheckoutGamesDir();
  return pickGamesRoot({
    explicit,
    envDir: env && env.AUDIT_GAMES_ROOT,
    siblingDir,
    mainCheckoutDir,
    siblingHasArtifacts: hasAnyGameSiteArtifact(siblingDir),
    mainCheckoutHasArtifacts: hasAnyGameSiteArtifact(mainCheckoutDir),
  });
}

/** 对游戏根下 9 款游戏 site + switch-lab 工具页 site 做只读包体试算（直接调用
 *  wx-package-gate 的 inspectWxPackageDir + evaluateWxPackageSizes，阈值恒用 DEFAULT_LIMITS）。
 *  结果恒标 L1 静态试算层，不冒称 L3 模拟器或 L4 真机分包通过。 */
export function runPackageTrialForGamesRoot(gamesRoot) {
  const measureOne = (gameId, scope) => {
    const siteDir = path.join(gamesRoot, gameId, 'site');
    let exists = false;
    try { exists = fs.statSync(siteDir).isDirectory(); } catch { exists = false; }
    if (!exists) {
      return {
        gameId, scope, siteDir, status: 'pending-missing-artifact',
        evidenceLayer: 'L1-static-web-site-trial', realDeviceVerified: false, simulatorVerified: false,
        note: 'site 目录不存在，不伪造字节数',
      };
    }
    try {
      const inspection = inspectWxPackageDir(siteDir);
      const result = evaluateWxPackageSizes(inspection);
      return {
        gameId,
        scope,
        siteDir,
        status: 'measured',
        manifestFound: Boolean(inspection.manifest),
        artifactKind: result.artifactKind,
        evidenceLayer: result.evidenceLayer || 'L1-static-web-site-trial',
        realDeviceVerified: false,
        simulatorVerified: false,
        mainBytes: result.actual.mainBytes,
        totalBytes: result.actual.totalBytes,
        pass: result.pass,
        exitCode: result.exitCode,
        verdict: result.pass ? 'PASS' : 'FAIL',
        failures: result.failures.map((f) => ({ code: f.code, bytes: f.bytes ?? null, limitBytes: f.limitBytes ?? null, overBy: f.overBy ?? null, message: f.message })),
      };
    } catch (err) {
      return {
        gameId, scope, siteDir, status: 'error', pass: false, exitCode: 2,
        evidenceLayer: 'L1-static-web-site-trial', realDeviceVerified: false, simulatorVerified: false,
        error: err && err.message ? err.message : String(err),
        note: '包体目录结构非法或读取失败，判 fail-closed',
      };
    }
  };

  const games = GAME_IDS.map((id) => measureOne(id, 'game'));
  const extraToolPages = EXTRA_TOOL_PAGE_IDS.map((id) => measureOne(id, 'extra-tool-page'));
  const measuredGames = games.filter((g) => g.status === 'measured');
  const failingGameIds = games.filter((g) => g.status !== 'measured' ? false : !g.pass).map((g) => g.gameId);
  const erroredGameIds = games.filter((g) => g.status === 'error').map((g) => g.gameId);
  return {
    evidenceLayer: 'L1-static-web-site-trial',
    artifactKind: 'Web site directory static trial (games/<id>/site) — not a WX DevTools package',
    realDeviceVerified: false,
    simulatorVerified: false,
    limits: { ...DEFAULT_LIMITS },
    summary: {
      requested: GAME_IDS.length,
      measured: measuredGames.length,
      pass: measuredGames.filter((g) => g.pass).length,
      fail: failingGameIds.length + erroredGameIds.length,
      failingGameIds: [...failingGameIds, ...erroredGameIds],
      pendingGameIds: games.filter((g) => g.status === 'pending-missing-artifact').map((g) => g.gameId),
      extraToolPageFailIds: extraToolPages.filter((g) => g.status === 'measured' && !g.pass).map((g) => g.gameId),
    },
    games,
    extraToolPages,
  };
}

/** 对真微信合集目录跑一次 wx-package-gate 静态字节门（只读），返回可记入报告的
 *  realCollectionStaticGate 输入。恒标 L1-static-bytes，不冒充 L3/L4。
 *  未提供目录时由 evidence-report.normalizeRealCollectionStaticGate 记 not-provided；
 *  目录不存在、结构非法或缺 game.json/app.json manifest 时抛错（fail-closed，
 *  与包体门 exit 2 口径一致）：无 manifest 的目录只能是 Web 试算或 manifestless
 *  目录，不得误记为真合集 measured 读数。 */
export function runRealCollectionStaticGate(realCollectionDir) {
  if (!realCollectionDir) return null;
  const dir = path.resolve(String(realCollectionDir));
  let isDir = false;
  try { isDir = fs.statSync(dir).isDirectory(); } catch { isDir = false; }
  if (!isDir) {
    throw new Error(`--real-collection-dir 不是存在的目录：${dir}（真合集静态门拒绝伪造读数）`);
  }
  const inspection = inspectWxPackageDir(dir);
  const result = evaluateWxPackageSizes(inspection);
  const artifactKind = result.artifactKind || null;
  if (!inspection.manifest || artifactKind !== 'wx-manifest-attributed') {
    throw new Error(`--real-collection-dir 不是带 game.json/app.json 的真微信合集目录：${dir}（inspection.manifest=${inspection.manifest ? 'present' : 'missing'}，artifactKind=${artifactKind || 'unknown'}；真合集静态门拒绝记录非 manifest 读数）`);
  }
  const label = path.basename(dir);
  const attributionSuffix = artifactKind === 'wx-manifest-attributed'
    ? '按 game.json subpackages 归属'
    : '按 artifactKind 归属';
  return {
    status: 'measured',
    source: `${label}（${artifactKind}，${attributionSuffix}）`,
    measuredAt: new Date().toISOString(),
    mainBytes: result.actual.mainBytes,
    totalBytes: result.actual.totalBytes,
    pass: result.pass,
    subpackages: result.actual.allSubpackages.map((s) => ({
      root: s.root,
      name: s.name,
      independent: Boolean(s.independent),
      bytes: s.bytes,
      pass: s.pass,
      overBy: s.overBy,
    })),
  };
}

function currentSourceRevision() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: AUDIT_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

export function buildReport({ gamesRoot, gamesRootSource = null, generatedAt, realCollectionDir = null } = {}) {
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
  const packageGateTrial = runPackageTrialForGamesRoot(gamesRoot);
  const realCollectionStaticGate = runRealCollectionStaticGate(realCollectionDir);

  return buildEvidenceChecklist({
    enumeration,
    completeness,
    capsuleAudits,
    gamesRootLabel: describeGamesRootLabel(gamesRoot, AUDIT_ROOT),
    gamesRootSource: gamesRootSource || null,
    packageGateTrial,
    realCollectionStaticGate,
    sourceRevision: currentSourceRevision(),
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
    const report = buildReport({ gamesRoot, gamesRootSource, realCollectionDir: opts.realCollectionDir });
    const { jsonPath, mdPath } = writeReportFiles(outDirAbs, report);

    stdout.write(`[wx-evidence-prep] evidence gaps=${report.counts.evidenceGapItems} (L4 pending=${report.counts.realDevicePendingItems}, L3 pending=${report.counts.simulatorPendingItems})\n`);
    stdout.write(`[wx-evidence-prep] wx API entries=${report.counts.apiEntries} callSites=${report.counts.callSites} stubMissing=${report.counts.stubMissingCount} stubAssignments=${report.wxApiAudit.stubAssignmentCount}\n`);
    stdout.write(`[wx-evidence-prep] capsule candidates=${report.counts.capsuleCandidateCount} pendingGames=${report.counts.capsulePendingGames} gamesRoot=${gamesRoot} (${gamesRootSource})\n`);
    stdout.write(`[wx-evidence-prep] wrote JSON: ${jsonPath}\n`);
    stdout.write(`[wx-evidence-prep] wrote MD  : ${mdPath}\n`);
    stdout.write(`[wx-evidence-prep] packageGateTrial: L1-static-web-site-trial 9-game pass=${report.packageGateTrial.summary.pass} fail=${report.packageGateTrial.summary.fail} pending=${report.packageGateTrial.summary.pendingGameIds.length} extraToolFails=${(report.packageGateTrial.summary.extraToolPageFailIds || []).join(',') || 'none'}（非 L3/L4 结论）\n`);
    const rg = report.realCollectionStaticGate;
    stdout.write(rg && rg.status === 'measured'
      ? `[wx-evidence-prep] realCollectionStaticGate: L1-static-bytes main=${rg.mainBytes} total=${rg.totalBytes} subPass=${rg.subpackagePassCount} subFail=${rg.subpackageFailCount} pass=${rg.pass}（真合集静态门，非 L3/L4 结论）\n`
      : '[wx-evidence-prep] realCollectionStaticGate: not-provided（未指定 --real-collection-dir，不伪造真合集读数）\n');
    stdout.write('[wx-evidence-prep] L1 离线静态准备完成：L1-mock/L3/L4 运行层均未执行，待验项见报告，不含任何真机数字、不冒称通过。\n');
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
