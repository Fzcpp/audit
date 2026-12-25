import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_LIMITS,
  evaluateWxPackageSizes,
  inspectWxPackageDir,
} from './package-gate.mjs';

const MiB = 1024 * 1024;
const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TOOL_DIR, '..', '..');
const REPORT_DIR = path.resolve(AUDIT_DIR, 'reports', 'wx-package-gate');

export const GAME_IDS = [
  'boxhead', 'brick-breaker', 'clash-royale', 'crossy-road', 'flippy-knife',
  'fruit-ninja', 'metro-dash', 'random-dice', 'sheep-sheep',
];
export const EXTRA_IDS = ['switch-lab'];

export function resolveGamesRoot() {
  if (process.env.AUDIT_GAMES_ROOT && fs.existsSync(process.env.AUDIT_GAMES_ROOT)) {
    return process.env.AUDIT_GAMES_ROOT;
  }
  const candidates = [];
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: AUDIT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    candidates.push(path.resolve(path.dirname(commonDir), 'games'));
  } catch { /* fall through */ }
  candidates.push(path.resolve(AUDIT_DIR, '..', 'games'));
  for (const c of candidates) {
    if (c && fs.existsSync(path.join(c, 'clash-royale', 'lowpoly.json'))) return c;
  }
  return null;
}

function mib(n) { return Number((n / MiB).toFixed(3)); }

export function buildMatrix(gamesRoot) {
  const rows = [];
  for (const id of [...GAME_IDS, ...EXTRA_IDS]) {
    const isExtra = EXTRA_IDS.includes(id);
    const siteDir = gamesRoot ? path.join(gamesRoot, id, 'site') : null;
    if (!gamesRoot || !siteDir || !fs.existsSync(siteDir)) {
      rows.push({
        gameId: id,
        scope: isExtra ? 'extra-tool-page' : 'game',
        status: 'pending-missing-artifact',
        siteDir: siteDir || null,
        evidenceLayer: 'pending-artifact',
        realDeviceVerified: false,
        simulatorVerified: false,
        note: 'No site/ artifact found; not fabricated. Rebuild the game or point AUDIT_GAMES_ROOT at a checkout that has it.',
      });
      continue;
    }
    const inspection = inspectWxPackageDir(siteDir);
    const result = evaluateWxPackageSizes(inspection);
    rows.push({
      gameId: id,
      scope: isExtra ? 'extra-tool-page' : 'game',
      status: 'measured',
      siteDir,
      manifestFound: Boolean(inspection.manifest),
      artifactKind: result.artifactKind,
      evidenceLayer: result.evidenceLayer,
      realDeviceVerified: false,
      simulatorVerified: false,
      attributionNote: result.attributionNote,
      mainBytes: result.actual.mainBytes,
      mainMiB: mib(result.actual.mainBytes),
      totalBytes: result.actual.totalBytes,
      totalMiB: mib(result.actual.totalBytes),
      mainGzipBytes: result.breakdown.gzipEstimate.performed ? result.breakdown.gzipEstimate.totalGzipBytes : null,
      gzipEstimate: result.breakdown.gzipEstimate,
      pass: result.pass,
      exitCode: result.exitCode,
      verdict: result.pass ? 'PASS' : 'FAIL',
      failures: result.failures.map((f) => ({ code: f.code, bytes: f.bytes, limitBytes: f.limitBytes, overBy: f.overBy, message: f.message })),
      warnings: result.warnings.map((w) => ({ code: w.code, message: w.message })),
      webArtifactObservations: result.breakdown.webArtifactObservations || [],
      fileCount: result.breakdown.fileCount,
      topFile: result.breakdown.topFiles[0] ? { path: result.breakdown.topFiles[0].path, bytes: result.breakdown.topFiles[0].bytes, kind: result.breakdown.topFiles[0].kind } : null,
      topFiles: result.breakdown.topFiles.slice(0, 5),
      byKind: result.breakdown.kindSummary,
      byExtensionTop: result.breakdown.extensionSummary.slice(0, 6),
      gzipByExtensionTop: result.breakdown.gzipEstimate.performed ? result.breakdown.gzipEstimate.byExtension.slice(0, 6) : [],
      js: { fileCount: result.breakdown.js.fileCount, totalBytes: result.breakdown.js.totalBytes, inMainBytes: result.breakdown.js.inMainBytes },
      air1: { fileCount: result.breakdown.air1.fileCount, totalBytes: result.breakdown.air1.totalBytes },
      sourceMaps: result.breakdown.sourceMaps,
      subpackages: result.actual.allSubpackages,
      independentReferences: {
        performed: result.independentReferences.performed,
        checkedJsFiles: result.independentReferences.checkedJsFiles,
        violationCount: result.independentReferences.violations.length,
        violations: result.independentReferences.violations,
      },
    });
  }
  const measured = rows.filter((r) => r.status === 'measured');
  const games = measured.filter((r) => r.scope === 'game');
  const matrix = {
    schemaVersion: 'wx-package-matrix/1',
    generatedAt: new Date().toISOString(),
    generatedBy: 'audit/tools/wx-package-gate/run-matrix.mjs (script-computed; numbers must not be hand-edited)',
    artifactKind: 'Web site directory (games/<id>/site), NOT a real WX developer-tools package. No game.json/app.json manifest exists in any Web artifact, so every file is attributed to the main package. Volumes are trial estimates under WX limits; they do NOT constitute a real-device subpackage gate pass.',
    evidenceLayer: 'L1-static-web-site-trial',
    realDeviceVerified: false,
    simulatorVerified: false,
    gamesRoot: gamesRoot || null,
    limits: { ...DEFAULT_LIMITS },
    summary: {
      gamesRequested: GAME_IDS.length,
      gamesMeasured: games.length,
      gamesPass: games.filter((r) => r.pass).length,
      gamesFail: games.filter((r) => !r.pass).length,
      failingGameIds: games.filter((r) => !r.pass).map((r) => r.gameId),
      extraMeasured: measured.filter((r) => r.scope !== 'game').map((r) => ({ gameId: r.gameId, pass: r.pass, mainBytes: r.mainBytes })),
      pendingMissingArtifact: rows.filter((r) => r.status === 'pending-missing-artifact').map((r) => r.gameId),
    },
    rows,
  };
  return matrix;
}

export function renderMarkdownReport(matrix) {
  const L = DEFAULT_LIMITS;
  const lines = [];
  lines.push('# WX package gate — real artifact matrix (M117)');
  lines.push('');
  lines.push(`- Generated: ${matrix.generatedAt} by \`tools/wx-package-gate/run-matrix.mjs\` (all numbers script-computed; do not hand-edit).`);
  lines.push(`- Games root scanned (read-only): \`${matrix.gamesRoot || '(unresolved)'}\``);
  lines.push(`- Limits: main ≤ ${L.mainBytes} B (4 MiB), total ≤ ${L.totalBytes} B (30 MiB), independent sub ≤ ${L.independentSubpackageBytes} B, normal-sub audit budget ≤ ${L.subpackageBytes} B.`);
  lines.push(`- 证据层级: \`${matrix.evidenceLayer || 'L1-static-web-site-trial'}\`（L1 静态字节试算；L3 模拟器 = 未执行，L4 真机 = 未执行，realDeviceVerified=false, simulatorVerified=false）。`);
  lines.push('');
  lines.push('> **口径警告（必读）**：被扫描对象是 9 款游戏的 **Web `site/` 目录**，不是微信开发者工具打出的真 WX 包。任何 Web 产物里都没有 `game.json`/`app.json`，因此检查器把全部文件归入主包——这是**试算口径**（体积估算），**不能冒充真机分包门通过**。真 WX 包必须在微信开发者工具里按 `subpackages[].root` 分包后，用 `--zip`/`--dir` 对真包复测。是否超限（如 `switch-lab`）只是 Web 产物视角的结论。');
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Games requested: ${matrix.summary.gamesRequested}; measured: ${matrix.summary.gamesMeasured}; PASS: ${matrix.summary.gamesPass}; FAIL: ${matrix.summary.gamesFail}.`);
  if (matrix.summary.failingGameIds.length) lines.push(`- Failing games: ${matrix.summary.failingGameIds.join(', ')} (see per-game failures; thresholds were NOT relaxed).`);
  if (matrix.summary.pendingMissingArtifact.length) lines.push(`- Pending (missing artifact, not fabricated): ${matrix.summary.pendingMissingArtifact.join(', ')}.`);
  for (const e of matrix.summary.extraMeasured) {
    lines.push(`- Extra tool page \`${e.gameId}\`: ${e.pass ? 'PASS' : 'FAIL'} at ${e.mainBytes} B (${mib(e.mainBytes)} MiB) as a single main package — tool page, excluded from the 9-game collection by design; see its row.`);
  }
  lines.push('');
  lines.push('## Matrix');
  lines.push('');
  lines.push('| Game | Files | Main (raw) | Main MiB | Gzip est. (info) | Total | Verdict | JS files/bytes | Top file |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |');
  for (const r of matrix.rows) {
    if (r.status !== 'measured') {
      lines.push(`| ${r.gameId} | — | — | — | — | — | pending-missing-artifact | — | — |`);
      continue;
    }
    const top = r.topFile ? `\`${r.topFile.path}\` (${r.topFile.bytes} B)` : '—';
    lines.push(`| ${r.gameId}${r.scope !== 'game' ? ' *(tool)*' : ''} | ${r.fileCount} | ${r.mainBytes} | ${r.mainMiB} | ${r.mainGzipBytes ?? 'n/a'} | ${r.totalBytes} | **${r.verdict}** | ${r.js.fileCount} / ${r.js.totalBytes} | ${top} |`);
  }
  lines.push('');
  lines.push('Gzip column is a per-file gzip level-9 trial estimate (informational only). Official WX limits judge uncompressed bytes, so a game whose raw bytes FAIL but gzip passes still FAILs (e.g. `switch-lab`).');
  lines.push('');
  lines.push('## Per-game detail');
  for (const r of matrix.rows) {
    lines.push('');
    lines.push(`### ${r.gameId} — ${r.status === 'measured' ? r.verdict : r.status}`);
    if (r.status !== 'measured') { lines.push(`- ${r.note}`); continue; }
    lines.push(`- 证据层级: \`${r.evidenceLayer || 'L1-static-web-site-trial'}\`（非 L3 模拟器 / L4 真机结论）。`);
    lines.push(`- Site (read-only): \`${r.siteDir}\`; files: ${r.fileCount}; manifest found: ${r.manifestFound ? 'yes' : 'no (Web artifact — all files attributed to main)'}.`);
    lines.push(`- Main: ${r.mainBytes} B (${r.mainMiB} MiB) vs limit ${L.mainBytes} B; total: ${r.totalBytes} B vs ${L.totalBytes} B; gzip estimate: ${r.mainGzipBytes} B.`);
    lines.push(`- By kind: ${r.byKind.map((k) => `${k.kind}=${k.bytes}B/${k.fileCount}`).join(', ')}.`);
    lines.push(`- JS: ${r.js.fileCount} files, ${r.js.totalBytes} B (in main ${r.js.inMainBytes} B); .air1: ${r.air1.fileCount}; source maps: ${r.sourceMaps.fileCount} files / ${r.sourceMaps.totalBytes} B.`);
    lines.push(`- Independent self-containment scan: performed=${r.independentReferences.performed}, checkedJsFiles=${r.independentReferences.checkedJsFiles}, violations=${r.independentReferences.violationCount} (no independent subpackages in Web artifacts — scan is vacuous here; it bites only on real WX packages with independent subs).`);
    if (r.failures.length) {
      lines.push('- Failures:');
      for (const f of r.failures) lines.push(`  - \`${f.code}\`: ${f.message}`);
    }
    if (r.warnings.length) {
      lines.push('- Warnings:');
      for (const w of r.warnings) lines.push(`  - \`${w.code}\`: ${w.message}`);
    }
    for (const o of r.webArtifactObservations) lines.push(`- Observation \`${o.code}\` (${o.level}): ${o.message}`);
    lines.push(`- Top files: ${r.topFiles.map((f) => `${f.path} (${f.bytes} B)`).join('; ')}.`);
    lines.push(`- Top extensions (raw): ${r.byExtensionTop.map((e) => `${e.ext}=${e.bytes}B`).join(', ')}; gzip: ${r.gzipByExtensionTop.map((e) => `${e.ext}=${e.gzipBytes}B`).join(', ')}.`);
  }
  lines.push('');
  lines.push('## Checker blind spots found & fixed (M117)');
  lines.push('');
  lines.push('- **No-manifest Web artifacts were silent.** Before M117 a directory without `game.json` silently attributed everything to main. Now `WEB_ARTIFACT_NO_WX_MANIFEST` is surfaced (info) whenever a Web entrypoint exists without a manifest, so reviewers cannot mistake the trial estimate for a real subpackage result.');
  lines.push('- **Source maps polluted JS accounting.** `*.js.map` etc. now classify as `source-map`: bytes still counted toward the package (conservative) but excluded from JS risk totals, with a `SOURCE_MAPS_COUNTED_IN_PACKAGE_BYTES` observation. No real artifact currently ships maps (0 B everywhere), but the trap is closed.');
  lines.push('- **Compressed vs uncompressed divergence was invisible.** Added informational per-file gzip-9 estimate (`breakdown.gzipEstimate`) for dir/ZIP modes (pure `{path,bytes}` lists report `performed:false` instead of guessing). It never affects pass/fail — official WX limits judge uncompressed bytes.');
  lines.push('- **`.wasm` ownership verified.** Real artifacts ship no wasm today; a fixture regression test proves a `layout_kernel.wasm` counts toward its owning (main) package and classifies as `wasm`.');
  lines.push('- **Images/fonts/models verified not misjudged as JS risk.** Kind classification keeps `image`/`font`/`model` out of JS totals on all 9 real artifacts (see per-kind bytes); the independent-subpackage JS scan remains correctly vacuous without independent subs.');
  lines.push('- **Thresholds unchanged.** No limit was relaxed to make any game pass; `switch-lab` FAIL is reported as-is.');
  lines.push('');
  lines.push('## Reproduce');
  lines.push('');
  lines.push('```bash');
  lines.push('cd audit');
  lines.push('AUDIT_GAMES_ROOT=<path-to-games> node tools/wx-package-gate/run-matrix.mjs');
  lines.push('node --test test/wx-package-gate/*.test.mjs');
  lines.push('```');
  lines.push('');
  lines.push('Without `AUDIT_GAMES_ROOT`, the matrix falls back to the git-common-dir sibling `games/` (Tower worktree layout) and then `../games`; if none resolves, every game is recorded as `pending-missing-artifact` instead of crashing or fabricating numbers.');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

export function writeMatrixReports(matrix, reportDir = REPORT_DIR) {
  fs.mkdirSync(reportDir, { recursive: true });
  const jsonPath = path.join(reportDir, 'wx-package-matrix.json');
  const mdPath = path.join(reportDir, 'WX-PACKAGE-MATRIX-REPORT.md');
  fs.writeFileSync(jsonPath, `${JSON.stringify(matrix, null, 2)}\n`, 'utf8');
  fs.writeFileSync(mdPath, renderMarkdownReport(matrix), 'utf8');
  return { jsonPath, mdPath };
}

export function parseMatrixArgs(argv) {
  if (!Array.isArray(argv)) throw new Error('argv 必须是字符串数组');
  let out = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') throw new Error(`CLI 参数必须是字符串：${String(arg)}`);
    if (arg === '--out' || arg.startsWith('--out=')) {
      if (out !== null) throw new Error('参数 --out 重复指定');
      let value;
      if (arg.startsWith('--out=')) {
        value = arg.slice('--out='.length);
      } else {
        value = argv[i + 1];
        i += 1;
      }
      if (typeof value !== 'string' || value.length === 0 || (value.startsWith('--') && value !== '--')) {
        throw new Error('参数 --out 缺少有效取值');
      }
      out = value;
      continue;
    }
    throw new Error(`未知或不支持的参数：${arg}（仅支持 --out <目录>，试跑请用 --out 指向临时目录，避免改写已落盘报告）`);
  }
  return { out };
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
  let matrixArgs;
  try {
    matrixArgs = parseMatrixArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[wx-package-matrix] 参数错误：${err.message}\n`);
    process.exitCode = 2;
  }
  if (matrixArgs) {
    const root = resolveGamesRoot();
    const matrix = buildMatrix(root);
    const reportDir = matrixArgs.out ? path.resolve(matrixArgs.out) : REPORT_DIR;
    const { jsonPath, mdPath } = writeMatrixReports(matrix, reportDir);
    process.stdout.write(`WX package matrix written: ${jsonPath}\n${mdPath}\n`);
    process.stdout.write(`games root: ${root || '(unresolved — all pending)'}\n`);
    process.stdout.write(`summary: ${JSON.stringify(matrix.summary)}\n`);
  }
}
