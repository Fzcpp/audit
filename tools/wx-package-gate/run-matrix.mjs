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

/** M276：M3 逐款 Go/No-Go 空矩阵模板的检查项定义（docs/07 §8.3 必验清单 +
 *  §8.2 证据分层）。模板只预填结构与待验层，不预填任何结论：
 *  每个检查项恒为 status='unverified'、verdict='pending'，必须等对应层级
 *  （L1-static-bytes / L3-simulator / L4-real-device）实测后由后续任务回填，
 *  禁止把 Web 试算 PASS 或真合集静态门 PASS 冒充为逐款 Go 结论。 */
export const M3_MATRIX_CHECKS = Object.freeze([
  Object.freeze({ id: 'pkg-static-bytes', topic: '包体静态字节门（主包/总包/分包未压缩字节 ≤ 硬限）', requiredLayer: 'L1-static-bytes' }),
  Object.freeze({ id: 'pkg-simulator-load', topic: 'L3 模拟器分包加载与 game.js require 解析', requiredLayer: 'L3-simulator' }),
  Object.freeze({ id: 'jsvm-globals', topic: 'JSVM 全局缺失与禁 eval/Function（TextEncoder/Path2D/Promise 时序）', requiredLayer: 'L4-real-device' }),
  Object.freeze({ id: 'wasm-instantiate', topic: 'WXWebAssembly 包路径 instantiate（.wasm/.wasm.br、无 ?v=）', requiredLayer: 'L3-simulator' }),
  Object.freeze({ id: 'webgl-matrix', topic: 'WebGL2/强制 WebGL1 可用性矩阵与单批实例数', requiredLayer: 'L4-real-device' }),
  Object.freeze({ id: 'gl-state-sync', topic: '共享 GL 上下文状态同步（ELEMENT_ARRAY_BUFFER null、WebGL1 顶点属性快照）', requiredLayer: 'L4-real-device' }),
  Object.freeze({ id: 'image-chain', topic: '图片链路（createImage 分包路径、SVG base64、禁 WebP、晚到局部更新）', requiredLayer: 'L4-real-device' }),
  Object.freeze({ id: 'font-text', topic: '字体与文本（wx.loadFont 返回、行高对拍、定宽数字槽、getTextLineHeight 耗时）', requiredLayer: 'L4-real-device' }),
  Object.freeze({ id: 'capsule-avoidance', topic: '胶囊避让（wx.getMenuButtonBoundingClientRect 实测 rect 回归）', requiredLayer: 'L4-real-device' }),
  Object.freeze({ id: 'system-info', topic: 'wx.getSystemInfoSync 返回形态（safeArea/pixelRatio/benchmarkLevel）', requiredLayer: 'L4-real-device' }),
]);

/** 纯函数：按游戏列表构建 M3 逐款 Go/No-Go 空矩阵（全部 pending/unverified，
 *  不填假结论）。extraToolPages（switch-lab 工具页）不进逐款矩阵（设计上排除合集）。 */
export function buildM3GoNoGoTemplate(gameIds = GAME_IDS) {
  return {
    schemaVersion: 'wx-m3-gonogo-template/1',
    generatedBy: 'audit/tools/wx-package-gate/run-matrix.mjs buildM3GoNoGoTemplate (M276; empty template, no verdict pre-filled)',
    purpose: 'M3 逐款 Go/No-Go 空矩阵模板：只提供逐款 × 检查项的待验结构；全部恒为 pending/unverified，不升级任何结论。须在 L1-static-bytes / L3-simulator / L4-real-device 对应层级实测后由后续任务回填（docs/07 §8.2、§8.3）。',
    evidencePolicy: 'Web site 试算（L1-static-web-site-trial）与真合集静态包门（L1-static-bytes）均不得冒充逐款 Go 结论；Go 必须逐项有对应层级实测证据，任一 check 未验则该款保持 No-Go/pending（docs/07 §8.2 四层不可僭越）。',
    overallVerdict: 'pending',
    checks: M3_MATRIX_CHECKS.map((c) => ({ ...c, requiredLayers: [c.requiredLayer] })),
    rows: gameIds.map((gameId) => ({
      gameId,
      scope: 'game',
      verdict: 'pending',
      checks: M3_MATRIX_CHECKS.map((c) => ({
        id: c.id,
        topic: c.topic,
        requiredLayer: c.requiredLayer,
        status: 'unverified',
        verdict: 'pending',
        evidence: null,
      })),
    })),
    summary: {
      gamesRequested: gameIds.length,
      go: 0,
      noGo: 0,
      pending: gameIds.length,
    },
  };
}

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
        kind: isExtra ? 'extra-tool-page-web-trial' : 'web-site-trial',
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
      kind: isExtra ? 'extra-tool-page-web-trial' : 'web-site-trial',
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
    schemaVersion: 'wx-package-matrix/2',
    generatedAt: new Date().toISOString(),
    generatedBy: 'audit/tools/wx-package-gate/run-matrix.mjs (script-computed; numbers must not be hand-edited)',
    artifactKind: 'Web site directory (games/<id>/site), NOT a real WX developer-tools package. No game.json/app.json manifest exists in any Web artifact, so every file is attributed to the main package. Volumes are trial estimates under WX limits; they do NOT constitute a real-device subpackage gate pass.',
    evidenceLayer: 'L1-static-web-site-trial',
    scopeNote: '本矩阵（schema wx-package-matrix/2）的 rows 是 9 款游戏 Web site 试算（kind=web-site-trial，恒标 L1-static-web-site-trial），与真微信合集（minigame-1）静态包门分开记录：真合集静态门由 check-wx-evidence.mjs --real-collection-dir 实测并记入 wx-evidence-checklist.json 的 realCollectionStaticGate（层级 L1-static-bytes，主包/总包/9 分包逐项）。两者都只是 L1 静态字节层结论，不得互相冒充，更不得冒充 L3 模拟器或 L4 真机分包通过（docs/07 §8.2、§8.3）。',
    realDeviceVerified: false,
    simulatorVerified: false,
    gamesRoot: gamesRoot || null,
    limits: { ...DEFAULT_LIMITS },
    m3GoNoGoTemplate: buildM3GoNoGoTemplate(),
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
  lines.push('# WX package gate — real artifact matrix (M117，M276 分层标注)');
  lines.push('');
  lines.push(`- Generated: ${matrix.generatedAt} by \`tools/wx-package-gate/run-matrix.mjs\` (all numbers script-computed; do not hand-edit).`);
  lines.push(`- Games root scanned (read-only): \`${matrix.gamesRoot || '(unresolved)'}\``);
  lines.push(`- Limits: main ≤ ${L.mainBytes} B (4 MiB), total ≤ ${L.totalBytes} B (30 MiB), independent sub ≤ ${L.independentSubpackageBytes} B, normal-sub uncapped (official no per-package limit; only total binds).`);
  lines.push(`- 证据层级: \`${matrix.evidenceLayer || 'L1-static-web-site-trial'}\`（L1 静态字节试算；L3 模拟器 = 未执行，L4 真机 = 未执行，realDeviceVerified=false, simulatorVerified=false）。`);
  lines.push('- 本矩阵的逐行结论都是 **9 款游戏 Web site 试算**（`kind=web-site-trial`，层级 `L1-static-web-site-trial`）；**真微信合集（minigame-1）静态包门**分开记录在 `reports/wx-evidence-prep/wx-evidence-checklist.json` 的 `realCollectionStaticGate` 字段（层级 `L1-static-bytes`），由 `check-wx-evidence.mjs --real-collection-dir` 实测生成。两者不得互相冒充，也不得冒充 L3/L4 分包通过。');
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
  if (matrix.m3GoNoGoTemplate) {
    const tpl = matrix.m3GoNoGoTemplate;
    lines.push('## M3 逐款 Go/No-Go 空矩阵模板（M276，全部 pending/unverified）');
    lines.push('');
    lines.push('> 本节由 `buildM3GoNoGoTemplate()` 生成，只是逐款 × 检查项的待验结构（docs/07 §8.3 必验清单）：每项恒为 `unverified`/`pending`，**不预填任何结论、不升级结论**。须在 L1-static-bytes / L3-simulator / L4-real-device 对应层级实测后由后续任务逐项回填并附证据；任一 check 未验则该款不得标 Go。');
    lines.push('');
    lines.push('| 游戏 | 逐款结论 | 检查项（全部待验） |');
    lines.push('| --- | --- | --- |');
    for (const row of tpl.rows || []) {
      const checks = (row.checks || []).map((c) => `${c.id}: pending`).join('、');
      lines.push(`| ${row.gameId} | \`${row.verdict}\` | ${checks} |`);
    }
    lines.push('');
    lines.push(`- 模板汇总: gamesRequested=${tpl.summary.gamesRequested}, go=${tpl.summary.go}, noGo=${tpl.summary.noGo}, pending=${tpl.summary.pending}（整体结论 \`${tpl.overallVerdict}\`）。`);
    lines.push('');
  }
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
