#!/usr/bin/env node
/**
 * Offline fixture runner for docs/08 Part A baseline divergence cases.
 *
 * Pure functions (parseArgs, validateOutDir, computeDivergences, renderMarkdownReport,
 * resolveStaticRequest) are safe to import in pure Node without starting Chrome, a server,
 * or child processes. Browser launch happens ONLY inside runSuite() when invoked via CLI.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { decodePng, samplePngRegion } from './png-probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(HERE, '..', '..');
export const DEFAULT_CASES_ROOT = path.join(AUDIT_ROOT, 'cases', 'baseline-divergences');
export const DEFAULT_REPO_ROOT = path.resolve(AUDIT_ROOT, '..');

export const CASE_IDS = [
  '01-dataset-delete-property',
  '02-filter-drop-shadow',
  '03-attribute-value-dedup',
  '04-events-w3c-semantics',
  '05-innerhtml-parser',
  '06-font-cache-generation',
  '07-shadow-margin-metrics',
  '08-template-cache-wiring',
];

export const MODES = ['both', 'chrome-only', 'audit-shim', 'build-game'];
export const VALID_MODES = MODES;
export const TYPO_MODES = new Set(['both', 'build-game']);
export const SHIM_MODES = new Set(['audit-shim']);

function safeRealpath(target) {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

function realpathIfExists(target) {
  if (fs.existsSync(target)) return safeRealpath(target);
  let cursor = path.dirname(target);
  while (cursor && cursor !== path.dirname(cursor)) {
    if (fs.existsSync(cursor)) {
      return path.join(safeRealpath(cursor), path.relative(cursor, target));
    }
    cursor = path.dirname(cursor);
  }
  return path.resolve(target);
}

export function isPathInside(parentDir, childPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return rel !== '' && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
}

function invalidOut(message, code = 'ERR_INVALID_OUT_DIR') {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function validateOutDir(outDir, options = {}) {
  if (!outDir || typeof outDir !== 'string' || !outDir.trim()) {
    throw invalidOut('out 目录不能为空', 'ERR_INVALID_OUT_DIR');
  }
  const repoRoot = realpathIfExists(path.resolve(options.repoRoot || DEFAULT_REPO_ROOT));
  const casesRoot = realpathIfExists(path.resolve(options.casesRoot || DEFAULT_CASES_ROOT));
  const resolved = path.resolve(outDir);
  const realResolved = realpathIfExists(resolved);
  for (const candidate of [resolved, realResolved]) {
    if (candidate === repoRoot || !isPathInside(repoRoot, candidate)) {
      throw invalidOut(`拒绝写入仓库外路径（或仓库根本身）: ${candidate}（仓库根: ${repoRoot}）`);
    }
    if (candidate === casesRoot || isPathInside(casesRoot, candidate) || isPathInside(candidate, casesRoot)) {
      throw invalidOut(`拒绝把 out 指向 cases 目录或其内部/父级: ${candidate}`);
    }
    if (options.typoraRoot) {
      const tRoot = realpathIfExists(path.resolve(options.typoraRoot));
      if (candidate === tRoot || isPathInside(tRoot, candidate) || isPathInside(candidate, tRoot)) {
        throw invalidOut(`拒绝把 out 写回 typora 目录: ${candidate}`);
      }
    }
    const forbiddenSubdirs = [
      path.join(repoRoot, '.git'),
      path.join(repoRoot, '.tower'),
      path.join(repoRoot, '.team'),
      path.join(AUDIT_ROOT, 'src'),
      path.join(AUDIT_ROOT, 'docs'),
      path.join(AUDIT_ROOT, 'tools'),
      path.join(AUDIT_ROOT, 'test'),
    ];
    for (const forbidden of forbiddenSubdirs) {
      if (candidate === forbidden || isPathInside(forbidden, candidate) || isPathInside(candidate, forbidden)) {
        throw invalidOut(`拒绝把 out 指向源码/协议目录: ${candidate}`);
      }
    }
  }
  return resolved;
}

export function parseArgs(argv = process.argv.slice(2)) {
  const config = {
    mode: null,
    chrome: null,
    typoraRoot: process.env.AUDIT_TYPORA_ROOT || null,
    out: path.join(AUDIT_ROOT, 'out', 'divergence-repro'),
    typroRuntime: null,
    typoRuntime: null,
    shimInject: false,
    shimBundle: null,
    casesRoot: DEFAULT_CASES_ROOT,
    caseFilter: null,
    timeoutMs: 30000,
    viewportWidth: 1000,
    viewportHeight: 900,
    skipLockCheck: false,
    chromeChannel: null,
    headless: true,
  };
  const needValue = (name, next) => {
    if (next === undefined || next === '' || String(next).startsWith('--')) throw new Error(`参数 ${name} 需要一个值`);
    return next;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('--')) throw new Error(`未知位置参数: ${raw}`);
    const eq = raw.indexOf('=');
    const flag = eq >= 0 ? raw.slice(0, eq) : raw;
    const inlineVal = eq >= 0 ? raw.slice(eq + 1) : undefined;
    const take = () => (inlineVal !== undefined ? needValue(flag, inlineVal) : needValue(flag, argv[++i]));
    switch (flag) {
      case '--mode': {
        const mode = take();
        const mapped = mode === 'typora' || mode === 'typo' ? 'both' : mode;
        if (!VALID_MODES.includes(mapped)) throw new Error(`未知 --mode ${mode}，可选 both|chrome-only|audit-shim|build-game`);
        config.mode = mapped;
        break;
      }
      case '--chrome':
        if (inlineVal !== undefined) config.chrome = inlineVal;
        else if (argv[i + 1] && !argv[i + 1].startsWith('--')) config.chrome = argv[++i];
        else config.chrome = 'auto';
        break;
      case '--typora-root':
        config.typoraRoot = take();
        break;
      case '--out':
        config.out = take();
        break;
      case '--typora-runtime':
        config.typroRuntime = take();
        config.typoRuntime = config.typroRuntime;
        break;
      case '--shim-inject':
        config.shimInject = inlineVal === undefined ? true : inlineVal !== 'false';
        break;
      case '--shim-bundle':
        config.shimBundle = take();
        break;
      case '--cases-root':
        config.casesRoot = path.resolve(take());
        break;
      case '--case':
      case '--cases':
        config.caseFilter = take().split(',').map((s) => s.trim()).filter(Boolean);
        break;
      case '--timeout':
        config.timeoutMs = Number(take());
        if (!(config.timeoutMs > 0)) throw new Error('--timeout 必须为正数毫秒');
        break;
      case '--viewport': {
        const [w, h] = take().split('x').map(Number);
        if (!(w > 0 && h > 0)) throw new Error('--viewport 需要 WIDTHxHEIGHT');
        config.viewportWidth = w;
        config.viewportHeight = h;
        break;
      }
      case '--chrome-channel':
        config.chromeChannel = take();
        break;
      case '--headed':
        config.headless = false;
        break;
      case '--skip-lock-check':
        config.skipLockCheck = true;
        break;
      case '--help':
        config.help = true;
        break;
      default:
        throw new Error(`未知参数: ${flag}`);
    }
  }
  if (!config.mode) config.mode = config.shimInject ? 'audit-shim' : 'chrome-only';
  return config;
}

export function normalizeReportRuns(input) {
  if (!input) return new Map();
  if (Array.isArray(input)) {
    const map = new Map();
    for (const item of input) if (item && item.caseId) map.set(item.caseId, item);
    return map;
  }
  if (input.caseId) return new Map([[input.caseId, input]]);
  const list = input.cases || input.results || input.runs || [];
  const map = new Map();
  for (const item of list) if (item && item.caseId) map.set(item.caseId, item);
  return map;
}

function checkPassMap(run) {
  const map = new Map();
  for (const c of run && Array.isArray(run.checks) ? run.checks : []) {
    if (c && typeof c.id === 'string') map.set(c.id, { ...c, origin: c.origin || 'page' });
  }
  for (const c of run && Array.isArray(run.externalChecks) ? run.externalChecks : []) {
    if (c && typeof c.id === 'string') map.set(c.id, { ...c, origin: c.origin || 'external' });
  }
  return map;
}

function shortValue(value, max = 120) {
  let s;
  try { s = typeof value === 'string' ? value : JSON.stringify(value); } catch { s = String(value); }
  if (s === undefined) s = 'undefined';
  if (s.length > max) s = s.slice(0, max - 1) + '…';
  return s;
}

function mdCell(value, max = 120) {
  return shortValue(value, max).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

export function computeDivergences(chromeReport, typoReport) {
  const chromeMap = normalizeReportRuns(chromeReport);
  const typoMap = normalizeReportRuns(typoReport);
  const allIds = new Set([...chromeMap.keys(), ...typoMap.keys()]);
  const caseIds = [...allIds].sort();

  const comparisons = [];
  const perCase = [];
  let divergenceCount = 0;
  let missingInTypoCount = 0;
  let missingInChromeCount = 0;
  let invalidCount = 0;
  let chromePassCount = 0;
  let typoraPassCount = 0;
  let totalChecks = 0;
  let casesWithDivergences = 0;

  for (const caseId of caseIds) {
    const chromeRun = chromeMap.get(caseId) || null;
    const typoRun = typoMap.get(caseId) || null;
    const cm = checkPassMap(chromeRun);
    const tm = checkPassMap(typoRun);
    const checkIds = [...new Set([...cm.keys(), ...tm.keys()])];
    const caseRows = [];
    let caseDiv = 0;

    for (const id of checkIds) {
      const c = cm.get(id);
      const t = tm.get(id);
      const chromePass = c ? c.pass === true : false;
      const typoPass = t ? t.pass === true : false;
      const chromePresent = !!c;
      const typoPresent = !!t;
      const divergence = chromePass && typoPresent && !typoPass;
      let status = 'match';
      if (!chromePresent) status = 'missing-in-chrome';
      else if (!typoPresent) status = 'missing-in-typo';
      else if (divergence) status = 'divergence';
      else if (!chromePass && !typoPass) status = 'both-fail';
      else if (!chromePass && typoPass) status = 'chrome-fail-only';
      if (chromePass) chromePassCount += 1;
      if (typoPass) typoraPassCount += 1;
      totalChecks += 1;
      if (!typoPresent) missingInTypoCount += 1;
      if (!chromePresent) missingInChromeCount += 1;
      if (divergence) {
        divergenceCount += 1;
        caseDiv += 1;
      }
      if (chromePresent && !chromePass) invalidCount += 1;
      caseRows.push({
        caseId,
        id,
        origin: (c && c.origin) || (t && t.origin) || 'page',
        claim: (c && c.claim) || (t && t.claim) || '',
        expected: c ? c.expected : (t ? t.expected : null),
        chromeActual: c ? c.actual : null,
        typoActual: t ? t.actual : null,
        chromePresent,
        typoPresent,
        chromePass,
        typoPass,
        divergence,
        bothPass: chromePass && typoPass,
        bothFail: !chromePass && !typoPass,
        chromeFailOnly: !chromePass && typoPass,
        missingInTypo: !typoPresent,
        status,
      });
    }

    const evidenceDiffs = [];
    if (chromeRun || typoRun) {
      const ce = (chromeRun && (chromeRun.evidence || chromeRun.externalEvidence)) || {};
      const te = (typoRun && (typoRun.evidence || typoRun.externalEvidence)) || {};
      const keys = [...new Set([...Object.keys(ce), ...Object.keys(te)])].sort();
      for (const key of keys) {
        const cs = JSON.stringify(ce[key]) || 'undefined';
        const ts = JSON.stringify(te[key]) || 'undefined';
        if (cs !== ts) evidenceDiffs.push({ caseId, key, chromeValue: ce[key] ?? null, typoValue: te[key] ?? null });
      }
    }

    perCase.push({ caseId, checkCount: caseRows.length, divergenceCount: caseDiv, divergences: caseRows.filter((r) => r.divergence).map((r) => r.id), evidenceDiffCount: evidenceDiffs.length });
    comparisons.push(...caseRows);
  }

  return {
    summary: {
      totalCases: caseIds.length,
      casesWithDivergences: perCase.filter((c) => c.divergenceCount > 0).length,
      totalChecks,
      chromePassCount,
      typoPassCount: typoraPassCount,
      divergenceCount,
      missingCount: missingInTypoCount + missingInChromeCount,
      missingInTypoCount,
      missingInChromeCount,
      invalidChromeFailCount: invalidCount,
      chromeExpectedPassViolations: comparisons.filter((r) => r.chromePresent && !r.chromePass).map((r) => `${r.caseId}:${r.id}`),
    },
    perCase,
    comparisons,
  };
}

export function renderMarkdownReport(report, comparison) {
  const cmp = comparison || computeDivergences(report && report.chrome, report && (report.typo || report.typora));
  const lines = [];
  lines.push('# Baseline divergences report (docs/08 Part A)');
  lines.push('');
  lines.push(`- mode: \`${(report && report.mode) || 'unknown'}\``);
  lines.push(`- generatedAt: ${(report && report.generatedAt) || new Date().toISOString()}`);
  lines.push(`- divergence definition: \`chromePass && typoPresent && !typoPass\`（含 externalChecks；单侧缺失标 \`missing-in-typo\` / \`missing-in-chrome\` 只算未测、不计 divergence；Chrome 端 fail 的条目在 \`status\` 中标为 \`both-fail\` / \`chrome-fail-only\`，不计 confirmed divergence）`);
  lines.push(`- summary: divergenceCount=${cmp.summary.divergenceCount}, casesWithDivergences=${cmp.summary.casesWithDivergences}/${cmp.summary.totalCases}, chromePass=${cmp.summary.chromePassCount}/${cmp.summary.totalChecks}, typoPass=${cmp.summary.typoPassCount}/${cmp.summary.totalChecks}, invalidChromeFail=${cmp.summary.invalidChromeFailCount}, missingInTypo=${cmp.summary.missingInTypoCount || 0}, missingInChrome=${cmp.summary.missingInChromeCount || 0}`);
  lines.push('');
  lines.push('## 每案汇总');
  lines.push('');
  lines.push('| caseId | checks | divergences | chromeFail 非预期检查数 |');
  lines.push('|---|---:|---:|---|');
  for (const pc of cmp.perCase) {
    const invalidForCase = cmp.comparisons.filter((r) => r.caseId === pc.caseId && r.chromePresent && !r.chromePass).length;
    lines.push(`| \`${pc.caseId}\` | ${pc.checkCount} | ${pc.divergenceCount} | ${invalidForCase} |`);
  }
  lines.push('');
  const byCase = new Map();
  for (const row of cmp.comparisons) {
    if (!byCase.has(row.caseId)) byCase.set(row.caseId, []);
    byCase.get(row.caseId).push(row);
  }
  for (const [caseId, rows] of byCase) {
    lines.push(`## ${caseId}`);
    lines.push('');
    lines.push('| check id | origin | claim | chromePass | typoPass | divergence | status | chromeActual | typoActual |');
    lines.push('|---|---|---|---|---|---|---|---|---|');
    for (const r of rows) {
      lines.push(`| \`${r.id}\` | ${r.origin} | ${mdCell(r.claim, 60)} | ${r.chromePass} | ${r.typoPass} | **${r.divergence}** | ${r.status} | ${mdCell(r.chromeActual, 90)} | ${mdCell(r.typoActual, 90)} |`);
    }
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

export function resolveStaticRequest(urlPath, mounts) {
  let decoded = String(urlPath || '/').split('?')[0].split('#')[0];
  try { decoded = decodeURIComponent(decoded); } catch { return null; }
  if (decoded.includes('\0')) return null;
  if (decoded.includes('%')) return null;
  for (const mount of mounts) {
    const prefix = mount.prefix.endsWith('/') ? mount.prefix : mount.prefix + '/';
    if (decoded === prefix.slice(0, -1) || decoded.startsWith(prefix)) {
      let rel = decoded.startsWith(prefix) ? decoded.slice(prefix.length) : '';
      if (!rel || rel.endsWith('/')) rel += 'index.html';
      const root = path.resolve(mount.root);
      const filePath = path.resolve(root, rel);
      if (filePath !== root && !isPathInside(root, filePath)) return null;
      return { filePath, root };
    }
  }
  return null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

export function startStaticServer(mounts, extraHandler = null) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      try {
        const pathname = String(req.url || '/').split('?')[0];
        if (extraHandler && extraHandler(req, res, pathname)) return;
        const found = resolveStaticRequest(pathname, mounts);
        if (!found || !fs.existsSync(found.filePath) || fs.statSync(found.filePath).isDirectory()) {
          res.statusCode = 404;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end('not found');
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', MIME[path.extname(found.filePath).toLowerCase()] || 'application/octet-stream');
        res.setHeader('cache-control', 'no-store');
        res.end(fs.readFileSync(found.filePath));
      } catch (err) {
        res.statusCode = 500;
        res.end(String(err && err.message || err));
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function discoverMainRoot() {
  try {
    const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0 && r.stdout.trim()) return path.dirname(path.resolve(r.stdout.trim()));
  } catch { /* ignore */ }
  return DEFAULT_REPO_ROOT;
}

export function findDefaultTyporaRoot() {
  const envRoot = process.env.AUDIT_TYPORA_ROOT;
  if (envRoot && fs.existsSync(path.join(envRoot, 'src', 'page', 'boot.js'))) return path.resolve(envRoot);
  const mainRoot = discoverMainRoot();
  const candidate = path.join(mainRoot, 'typora-wt-audit');
  if (fs.existsSync(path.join(candidate, 'src', 'page', 'boot.js'))) return candidate;
  return null;
}

function extractInlineScripts(html) {
  const scripts = [];
  const re = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script\s*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[1] && m[1].trim()) scripts.push(m[1]);
  }
  return scripts;
}

function stripInlineScripts(html) {
  return html.replace(/<script\b(?![^>]*\bsrc\s*=)[^>]*>[\s\S]*?<\/script\s*>/gi, '');
}

async function buildTypoFixtureSite({ caseId, caseDir, outRoot, typoraRoot, viewport }) {
  const htmlSource = fs.readFileSync(path.join(caseDir, 'index.html'), 'utf8');
  const inlineScripts = extractInlineScripts(htmlSource);
  const buildSrc = path.join(outRoot, 'build-src', caseId);
  fs.mkdirSync(buildSrc, { recursive: true });
  fs.writeFileSync(path.join(buildSrc, 'case.js'), inlineScripts.join('\n;\n') + '\n', 'utf8');
  let srcHtml = stripInlineScripts(htmlSource);
  srcHtml = srcHtml.replace('</body>', '  <script src="./case.js"></script>\n</body>');
  if (!srcHtml.includes('<script')) srcHtml += '\n<script src="./case.js"></script>\n';
  fs.writeFileSync(path.join(buildSrc, 'index.html'), srcHtml, 'utf8');

  const compiledOut = path.join(outRoot, 'compiled', caseId);
  fs.rmSync(compiledOut, { recursive: true, force: true });
  const compatBuildUrl = pathToFileURL(path.join(typoraRoot, 'compat', 'tools', 'build-game.mjs')).href;
  const { buildGame } = await import(compatBuildUrl);
  await buildGame({ game: caseId, src: buildSrc, out: compiledOut, viewport });

  const appOut = path.join(outRoot, 'typo-site', caseId);
  fs.mkdirSync(appOut, { recursive: true });
  fs.copyFileSync(path.join(compiledOut, 'compiled.json'), path.join(appOut, 'compiled.json'));
  fs.copyFileSync(path.join(compiledOut, 'game.iife.js'), path.join(appOut, 'game.iife.js'));

  const bootCode = [
    `import { startTypora } from "/__typora__/src/page/boot.js";`,
    `globalThis.__hostDocument = document;`,
    `await startTypora({`,
    `  compatBase: "/__typora__/compat/src",`,
    `  wasmUrl: "/__typora__/layout-kernel/dist/layout_kernel.wasm",`,
    `  compiledUrl: "./compiled.json",`,
    `  scriptUrl: "./game.iife.js",`,
    `});`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(appOut, 'typora-boot.js'), bootCode, 'utf8');
  fs.writeFileSync(path.join(appOut, 'index.html'), [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${caseId} · typora</title>`,
    '<style>html, body { margin: 0; padding: 0; background: #ffffff; overflow: hidden; } body > canvas { display: block; }</style>',
    '</head>',
    '<body>',
    '<pre id="out" style="position:absolute;left:-10000px;top:0"></pre>',
    '<script type="module" src="./typora-boot.js"></script>',
    '</body>',
    '</html>',
    '',
  ].join('\n'), 'utf8');
  return appOut;
}

export function buildShimEntrySource(typoraRoot) {
  const abs = (rel) => path.join(typoraRoot, rel).replace(/\\/g, '/');
  return [
    `import { installDomShim } from ${JSON.stringify(abs('compat/src/dom/shim.js'))};`,
    `import { createBrowserPlatform } from ${JSON.stringify(abs('compat/src/platform/browser.js'))};`,
    `import { UINode, setActiveRules, setActiveVariables, setActivePseudoRules } from ${JSON.stringify(abs('compat/src/ui/tree.js'))};`,
    `import { compileCSS } from ${JSON.stringify(abs('compat/src/css/compile.js'))};`,
    `import { layout as compatLayout } from ${JSON.stringify(abs('compat/src/layout/index.js'))};`,
    `import { setLayoutHost } from ${JSON.stringify(abs('compat/src/ui/layout-host.js'))};`,
    `import { isDirty } from ${JSON.stringify(abs('compat/src/ui/painter.js'))};`,
    `import { setActiveKeyframes } from ${JSON.stringify(abs('compat/src/ui/animation.js'))};`,
    'globalThis.__installAuditShim = function (opts) {',
    '  if (globalThis.__auditShimInstalled) return globalThis.__auditShimDom;',
    '  const options = opts || {};',
    '  const hostDoc = globalThis.__hostDocument || options.document || document;',
    '  const hostWin = globalThis.__hostWindow || options.window || window;',
    '  const fixtureCss = typeof options.cssText === "string" ? options.cssText : "";',
    '  globalThis.__hostApis = { document: hostDoc, window: hostWin, MutationObserver: hostWin.MutationObserver, ResizeObserver: hostWin.ResizeObserver, Event: hostWin.Event, PointerEvent: hostWin.PointerEvent, MouseEvent: hostWin.MouseEvent, Image: hostWin.Image };',
    '  const platform = createBrowserPlatform({ strict: true, doc: hostDoc, win: hostWin });',
    '  const root = new UINode("body");',
    '  root.tagName = "BODY";',
    '  root.attrs = root.attrs || {};',
    '  root._ownerDocument = hostDoc;',
    '  let compiled = { rules: [], variables: {}, dynamicVariables: {}, pseudoRules: [], keyframes: {} };',
    '  try {',
    '    const cssResult = compileCSS(fixtureCss, { strict: false, viewport: { width: hostWin.innerWidth || 1000, height: hostWin.innerHeight || 900 }, pointerCoarse: false });',
    '    compiled = { rules: cssResult.rules || [], variables: cssResult.variables || {}, dynamicVariables: cssResult.dynamicVariables || {}, pseudoRules: cssResult.pseudoRules || [], keyframes: cssResult.keyframes || {} };',
    '  } catch (cssErr) { globalThis.__auditShimCssError = String(cssErr && cssErr.message || cssErr); }',
    '  setActiveRules(compiled.rules);',
    '  setActiveVariables(Object.assign({}, compiled.variables, compiled.dynamicVariables));',
    '  setActivePseudoRules(compiled.pseudoRules);',
    '  setActiveKeyframes(compiled.keyframes);',
    '  const SKIP_TAGS = new Set(["script", "style", "link", "meta", "title"]);',
    '  const SKIP_ATTRS = new Set(["src"]);',
    '  function importHostNode(hostNode) {',
    '    if (!hostNode) return null;',
    '    if (hostNode.nodeType === 3) {',
    '      const tn = new UINode("#text");',
    '      tn._text = String(hostNode.textContent || "");',
    '      return tn;',
    '    }',
    '    if (hostNode.nodeType !== 1) return null;',
    '    const tag = String(hostNode.tagName || "div").toLowerCase();',
    '    if (SKIP_TAGS.has(tag)) return null;',
    '    const node = new UINode(tag);',
    '    if (hostNode.id) node.id = String(hostNode.id);',
    '    const cls = hostNode.getAttribute && hostNode.getAttribute("class");',
    '    if (cls) node.className = String(cls);',
    '    if (hostNode.attributes) {',
    '      for (let i = 0; i < hostNode.attributes.length; i++) {',
    '        const a = hostNode.attributes[i];',
    '        const name = String(a.name || "").toLowerCase();',
    '        if (name === "id" || name === "class" || SKIP_ATTRS.has(name)) continue;',
    '        if (name === "src") continue;',
    '        node.setAttribute(name, a.value);',
    '      }',
    '    }',
    '    const styleAttr = hostNode.getAttribute && hostNode.getAttribute("style");',
    '    if (styleAttr) node.setAttribute("style", styleAttr);',
    '    const kids = hostNode.childNodes || [];',
    '    for (let i = 0; i < kids.length; i++) {',
    '      const child = importHostNode(kids[i]);',
    '      if (child) node.appendChild(child);',
    '    }',
    '    return node;',
    '  }',
    '  if (hostDoc.body && hostDoc.body.childNodes) {',
    '    for (let i = 0; i < hostDoc.body.childNodes.length; i++) {',
    '      const child = importHostNode(hostDoc.body.childNodes[i]);',
    '      if (child) root.appendChild(child);',
    '    }',
    '  }',
    '  const viewport = { width: hostWin.innerWidth || 1000, height: hostWin.innerHeight || 900 };',
    '  const dom = installDomShim(platform, root, {',
    '    installGlobals: true,',
    '    overwriteGlobals: true,',
    '    rules: compiled.rules,',
    '    variables: compiled.variables,',
    '    pseudoRules: compiled.pseudoRules,',
    '    viewport: viewport,',
    '  });',
    '  globalThis.__auditShimScope = {',
    '    window: dom.window,',
    '    document: dom.document,',
    '    getComputedStyle: dom.getComputedStyle,',
    '    ResizeObserver: dom.globals.ResizeObserver,',
    '    Event: dom.globals.Event,',
    '    MouseEvent: dom.globals.MouseEvent,',
    '    CustomEvent: dom.globals.CustomEvent,',
    '    PointerEvent: dom.globals.PointerEvent,',
    '    requestAnimationFrame: dom.window.requestAnimationFrame,',
    '    cancelAnimationFrame: dom.window.cancelAnimationFrame,',
    '    MutationObserver: undefined',
    '  };',
    '  let layoutCount = 0;',
    '  let paintCount = 0;',
    '  setLayoutHost(function () {',
    '    if (!isDirty(root) && !(root.dirty && root.dirty.layout)) return false;',
    '    compatLayout(root, viewport);',
    '    if (typeof root.clearDirty === "function") root.clearDirty();',
    '    layoutCount += 1;',
    '    return true;',
    '  });',
    '  try { globalThis.__typora = { dom, root, platform, compiled, stats: { get layouts() { return layoutCount; }, get paints() { return paintCount; } }, lastFrame: { layoutMs: 0, frameMs: 0, layoutKind: "js-compat" } }; } catch (_) {}',
    '  globalThis.__auditShimInstalled = true;',
    '  globalThis.__auditShimDom = dom;',
    '  return dom;',
    '};',
    '',
  ].join('\n');
}

export function extractInlineStyles(html) {
  return [...String(html || '').matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)]
    .map((m) => m[1])
    .filter((s) => s && s.trim());
}

function escapeScriptClose(code) {
  return String(code || '').replace(/<\/script/gi, '<\\/script');
}

export function buildShimBootstrapCall(htmlSource, hasInstallAuditShim = true) {
  const cssJson = JSON.stringify(extractInlineStyles(htmlSource).join('\n'));
  if (!hasInstallAuditShim) return 'void ' + cssJson + ';';
  return `globalThis.__installAuditShim({ cssText: ${cssJson} });`;
}

const SHIM_SCOPE_PARAMS = [
  'window',
  'document',
  'getComputedStyle',
  'ResizeObserver',
  'Event',
  'MouseEvent',
  'CustomEvent',
  'PointerEvent',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'MutationObserver',
];

export function buildShimScriptWrapper(code) {
  const fallbackExpr = '{ window: globalThis.window, document: globalThis.document, getComputedStyle: globalThis.getComputedStyle, ResizeObserver: globalThis.ResizeObserver, Event: globalThis.Event, MouseEvent: globalThis.MouseEvent, CustomEvent: globalThis.CustomEvent, PointerEvent: globalThis.PointerEvent, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame, MutationObserver: globalThis.MutationObserver }';
  return [
    `var __scope = globalThis.__auditShimScope || ${fallbackExpr};`,
    `(function (${SHIM_SCOPE_PARAMS.join(', ')}) {`,
    String(code || ''),
    '\n;\n}).call(globalThis, ' + SHIM_SCOPE_PARAMS.map((n) => `__scope.${n}`).join(', ') + ');',
  ].join('\n');
}

export function buildShimFixtureHtml(htmlSource, shimBundleText) {
  const scripts = extractInlineScripts(htmlSource);
  const staticHtml = stripInlineScripts(htmlSource);
  const injected = [
    `<script>\n${escapeScriptClose(shimBundleText)}\n</script>`,
    `<script>\n${buildShimBootstrapCall(htmlSource, true)}\n</script>`,
    ...scripts.map((code) => `<script>\n${escapeScriptClose(buildShimScriptWrapper(code))}\n</script>`),
    '</body>',
  ].join('\n');
  if (/<\/body\s*>/i.test(staticHtml)) return staticHtml.replace(/<\/body\s*>/i, injected);
  return staticHtml + '\n' + injected;
}

export function buildCdpTouchSequence(tx, ty) {
  const t1 = { x: Math.round(tx - 30), y: Math.round(ty), id: 11, radiusX: 2, radiusY: 2, force: 1 };
  const t2 = { x: Math.round(tx + 30), y: Math.round(ty), id: 22, radiusX: 2, radiusY: 2, force: 1 };
  return [
    { type: 'touchStart', touchPoints: [t1] },
    { type: 'touchStart', touchPoints: [t1, t2] },
    { type: 'touchMove', touchPoints: [{ ...t2, x: t2.x + 1 }] },
    { type: 'touchEnd', touchPoints: [] },
  ];
}

export async function bundleShimWithEsbuild(typoraRoot, writeOutFile = null) {
  const requireFromTypora = createRequire(path.join(typoraRoot, 'package.json'));
  const esbuild = requireFromTypora('esbuild');
  const contents = buildShimEntrySource(typoraRoot);
  const result = await esbuild.build({
    stdin: { contents, resolveDir: typoraRoot, sourcefile: 'audit-shim-entry.js', loader: 'js' },
    bundle: true,
    write: false,
    external: ['taffy-layout'],
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    logLevel: 'silent',
  });
  const text = result.outputFiles[0].text;
  if (writeOutFile) fs.writeFileSync(writeOutFile, text, 'utf8');
  return text;
}

function hostProbeInitScriptSource() {
  return [
    '(function () {',
    '  if (!globalThis.__hostDocument) globalThis.__hostDocument = document;',
    '  if (!globalThis.__hostWindow) globalThis.__hostWindow = window;',
    '  if (!globalThis.__hostApis) {',
    '    globalThis.__hostApis = {',
    '      document: document, window: window,',
    '      MutationObserver: window.MutationObserver, ResizeObserver: window.ResizeObserver,',
    '      Event: window.Event, PointerEvent: window.PointerEvent, MouseEvent: window.MouseEvent,',
    '      Image: window.Image',
    '    };',
    '  }',
    '  globalThis.__typoraLayoutTrace = globalThis.__typoraLayoutTrace || [];',
    '  globalThis.__typoraBuildRunProbe = globalThis.__typoraBuildRunProbe || {};',
    '  globalThis.__glLayerStats = globalThis.__glLayerStats || { createTexture: 0, deleteTexture: 0, texImage2D: 0, blitFramebuffer: 0, blendFuncSeparate: 0 };',
    '  try {',
    '    var stats = globalThis.__glLayerStats;',
    '    ["WebGL2RenderingContext", "WebGLRenderingContext"].forEach(function (ctorName) {',
    '      var Ctor = globalThis[ctorName];',
    '      if (!Ctor || !Ctor.prototype || Ctor.prototype.__auditWrapped) return;',
    '      Ctor.prototype.__auditWrapped = true;',
    '      ["createTexture", "deleteTexture", "texImage2D", "blitFramebuffer", "blendFuncSeparate"].forEach(function (fnName) {',
    '        var orig = Ctor.prototype[fnName];',
    '        if (typeof orig !== "function") return;',
    '        Ctor.prototype[fnName] = function () { stats[fnName] = (stats[fnName] || 0) + 1; return orig.apply(this, arguments); };',
    '      });',
    '    });',
    '  } catch (_) {}',
    '  globalThis.__hostImageSrcTrace = globalThis.__hostImageSrcTrace || [];',
    '  try {',
    '    var desc = Object.getOwnPropertyDescriptor(globalThis.HTMLImageElement.prototype, "src");',
    '    if (desc && desc.set && !desc.set.__auditWrapped) {',
    '      var wrappedSet = function (v) { globalThis.__hostImageSrcTrace.push({ value: String(v).slice(0, 80), t: Date.now() }); return desc.set.call(this, v); };',
    '      wrappedSet.__auditWrapped = true;',
    '      Object.defineProperty(globalThis.HTMLImageElement.prototype, "src", { configurable: true, enumerable: desc.enumerable, get: desc.get, set: wrappedSet });',
    '    }',
    '  } catch (_) {}',
    '})();',
  ].join('\n');
}

function externalChecksForCase(caseId, probe) {
  const checks = [];
  const addExt = (id, claim, expected, actual, detail) => {
    checks.push({ id, origin: 'external-probe', claim, expected, actual, pass: JSON.stringify(expected) === JSON.stringify(actual), detail: detail || '' });
  };
  if (caseId === '02-filter-drop-shadow' && probe.screenshotRois) {
    const s = probe.screenshotRois;
    const sh = s.shadowRoi || {};
    const bl = s.blurEdgeRoi || {};
    const shHasDark = typeof sh.darkPixelCount === 'number' ? sh.darkPixelCount > 0 || sh.meanRgb[0] < 240 : false;
    const blHasBleed = typeof bl.nonWhitePixelCount === 'number' ? bl.nonWhitePixelCount > 0 : false;
    addExt('ext-dom-drop-shadow-paints-shadow-pixels', 'External page screenshot ROI below drop-shadow chip contains dark shadow pixels on white background', true, shHasDark, JSON.stringify(sh));
    addExt('ext-dom-blur-paints-spread-pixels', 'External page screenshot ROI at the edge of blur(6px) chip contains blurred non-white pixels', true, blHasBleed, JSON.stringify(bl));
  }
  if (caseId === '04-events-w3c-semantics' && probe.input) {
    const { contextmenu: ctx, touch, inert } = probe.input;
    addExt('ext-cdp-right-click-delivers-contextmenu', 'Real right-button mouse click dispatches contextmenu with button=2, cancelable, preventDefault applied', { countGt0: true, button: 2, defaultPrevented: true }, { countGt0: !!(ctx && ctx.count > 0), button: ctx ? ctx.button : null, defaultPrevented: ctx ? ctx.defaultPrevented : false });
    const touchDowns = touch && Array.isArray(touch.events) ? touch.events.filter((e) => e.type === 'pointerdown') : [];
    addExt('ext-cdp-touch-delivers-touch-pointertype', 'Touch input pointerdown events delivered to element have pointerType === "touch"', true, touchDowns.length > 0 && touchDowns.every((e) => e.pointerType === 'touch'), JSON.stringify(touchDowns));
    addExt('ext-cdp-two-fingers-have-distinct-pointer-ids', 'Two simultaneous touch points produce distinct simultaneous active pointerIds (maxActive >= 2)', true, !!(touch && touch.maxActive >= 2), 'maxActive=' + (touch && touch.maxActive));
    addExt('ext-cdp-synthesized-pointer-has-stop-immediate', 'Pointer events delivered by the platform input channel expose a callable stopImmediatePropagation method', true, touchDowns.length > 0 && touchDowns.every((e) => e.stopImmType === 'function'));
    addExt('ext-cdp-inert-background-button-click-blocked', 'Coordinate click on a button inside an inert subtree does not trigger the button click handler', 0, inert ? inert.bgClicks : -1);
  }
  return checks;
}

async function runExternalProbes(page, caseId, runResult, isTypo) {
  const externalEvidence = {};
  const extraScripts = [];

  try {
    const canvasSupported = await page.evaluate(() => {
      const c = document.createElement('canvas');
      return !!(c && c.getContext && c.getContext('2d'));
    });
    if (caseId === '02-filter-drop-shadow' && runResult && runResult.evidence) {
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
      const pngBuf = await page.screenshot({ type: 'png' });
      const png = decodePng(pngBuf);
      const ev = runResult.evidence;
      const rois = {};
      for (const key of ['shadowRoi', 'blurEdgeRoi']) {
        if (ev[key]) rois[key] = samplePngRegion(png, ev[key]);
      }
      if (ev.plainControlPoint) {
        rois.plainControl = samplePngRegion(png, { x: ev.plainControlPoint.x - 4, y: ev.plainControlPoint.y - 4, width: 8, height: 8 });
      }
      externalEvidence.screenshotRois = rois;
    }

    if (caseId === '03-attribute-value-dedup' && isTypo) {
      const layoutProbe = await page.evaluate(async () => {
        const host = globalThis;
        const app = host.__typora;
        const doc = (app && app.dom && app.dom.document) || document;
        const el = doc.getElementById('aria-btn');
        if (!el) return { available: false };
        const nextFrame = () => new Promise((r) => (host.requestAnimationFrame || requestAnimationFrame)(() => r()));
        await nextFrame();
        await nextFrame();
        const l0 = app && app.stats ? app.stats.layouts : null;
        for (let i = 0; i < 20; i += 1) el.setAttribute('aria-pressed', 'false');
        await nextFrame();
        await nextFrame();
        const l1 = app && app.stats ? app.stats.layouts : null;
        return { available: l0 !== null && l1 !== null, layoutsBefore: l0, layoutsAfter: l1, delta: l1 !== null && l0 !== null ? l1 - l0 : null };
      });
      externalEvidence.typoStatsLayoutsDelta = layoutProbe;
    }

    if (caseId === '04-events-w3c-semantics') {
      const targets = await page.evaluate(() => {
        if (typeof globalThis.__typoraExternalGetTargets === 'function') return globalThis.__typoraExternalGetTargets();
        const winObj = (globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.window) || globalThis;
        if (typeof winObj.__inputProbeTargets === 'function') return winObj.__inputProbeTargets();
        if (typeof globalThis.__inputProbeTargets === 'function') return globalThis.__inputProbeTargets();
        return null;
      });
      if (targets) {
        const input = {};
        try {
          await page.mouse.click(targets.contextmenu.x, targets.contextmenu.y, { button: 'right' });
          await page.waitForTimeout(40);
          await page.evaluate(() => {
            const winObj = (globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.window) || globalThis;
            if (winObj.__contextMenuProbe) globalThis.__syncCtxProbe = winObj.__contextMenuProbe;
          });
          input.contextmenu = await page.evaluate(() => globalThis.__syncCtxProbe || (globalThis.__contextMenuProbe || null));
        } catch (err) { input.contextmenuError = String(err && err.message || err); }

        try {
          const client = await page.context().newCDPSession(page);
          try {
            const tx = targets.touch.x;
            const ty = targets.touch.y;
            const seq = buildCdpTouchSequence(tx, ty);
            await client.send('Input.dispatchTouchEvent', seq[0]);
            await client.send('Input.dispatchTouchEvent', seq[1]);
            await page.waitForTimeout(40);
            await client.send('Input.dispatchTouchEvent', seq[2]);
            await page.waitForTimeout(40);
            await client.send('Input.dispatchTouchEvent', seq[3]);
            await page.waitForTimeout(40);
          } finally {
            await client.detach().catch(() => {});
          }
        } catch (err) {
          input.touchError = String(err && err.message ? err.message : err);
        } finally {
          try {
            input.touch = await page.evaluate(() => {
              const winObj = (globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.window) || globalThis;
              return winObj.__touchProbe || globalThis.__touchProbe || null;
            });
          } catch (readErr) {
            if (!input.touchError) input.touchError = String(readErr && readErr.message ? readErr.message : readErr);
          }
        }

        try {
          await page.mouse.click(targets.inertButton.x, targets.inertButton.y, { button: 'left' });
          await page.waitForTimeout(40);
          input.inert = await page.evaluate(() => {
            const winObj = (globalThis.__typora && globalThis.__typora.dom && globalThis.__typora.dom.window) || globalThis;
            if (typeof winObj.__clearInputProbeInert === 'function') winObj.__clearInputProbeInert();
            return winObj.__inertClickProbe || globalThis.__inertClickProbe || null;
          });
        } catch (err) { input.inertError = String(err && err.message || err); }

        externalEvidence.input = input;
        externalEvidence.inputTargets = targets;
      }
    }

    if (caseId === '07-shadow-margin-metrics') {
      await page.evaluate(async () => {
        const h = globalThis;
        if (typeof h.__zIndexToggleProbe === 'function') h.__zIndexToggleProbe();
        if (typeof h.requestAnimationFrame === 'function') {
          await new Promise((r) => h.requestAnimationFrame(() => h.requestAnimationFrame(r)));
        } else {
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        }
      });
      const before = await page.evaluate(() => {
        const h = globalThis;
        return {
          buildProbe: h.__typoraBuildRunProbe ? JSON.parse(JSON.stringify(h.__typoraBuildRunProbe)) : null,
          gl: h.__glLayerStats ? { ...h.__glLayerStats } : null,
        };
      });
      const pngBuf = await page.screenshot({ type: 'png' });
      const png = decodePng(pngBuf);
      const rois = {};
      const evRois = runResult && runResult.evidence && runResult.evidence.rois;
      if (evRois) for (const [k, r] of Object.entries(evRois)) rois[k] = samplePngRegion(png, r);
      const after = await page.evaluate(() => {
        const h = globalThis;
        return {
          buildProbe: h.__typoraBuildRunProbe ? JSON.parse(JSON.stringify(h.__typoraBuildRunProbe)) : null,
          gl: h.__glLayerStats ? { ...h.__glLayerStats } : null,
        };
      });
      externalEvidence.buildRunBeforeAfter = { before, after };
      externalEvidence.screenshotRois = rois;
    }

    if (caseId === '08-template-cache-wiring') {
      const trace = await page.evaluate(async () => {
        if (typeof globalThis.__templateExternalProbe === 'function') await globalThis.__templateExternalProbe();
        await new Promise((r) => setTimeout(r, 120));
        const h = globalThis;
        const traceArr = Array.isArray(h.__typoraLayoutTrace) ? h.__typoraLayoutTrace : [];
        let maxEntries = 0;
        let maxHits = 0;
        let saw = false;
        for (const row of traceArr) {
          if (row && typeof row.templateEntries === 'number') { saw = true; if (row.templateEntries > maxEntries) maxEntries = row.templateEntries; }
          if (row && typeof row.templateHits === 'number' && row.templateHits > maxHits) maxHits = row.templateHits;
        }
        const metrics = h.__typoraMetrics && typeof h.__typoraMetrics.snapshot === 'function' ? h.__typoraMetrics.snapshot() : null;
        return { traceLength: traceArr.length, maxTemplateEntries: saw ? maxEntries : null, maxTemplateHits: saw ? maxHits : null, metricsSample: metrics ? JSON.parse(JSON.stringify(metrics)).slice ? null : metrics : null };
      });
      externalEvidence.templateTrace = trace;
    }

    externalEvidence.hostTitle = await page.evaluate(() => document.title);
    if (isTypo) {
      externalEvidence.hostImageSrcAssignments = await page.evaluate(() => (globalThis.__hostImageSrcTrace || []).length);
      externalEvidence.glLayerStats = await page.evaluate(() => (globalThis.__glLayerStats ? { ...globalThis.__glLayerStats } : null));
      externalEvidence.typoStats = await page.evaluate(() => (globalThis.__typora && globalThis.__typora.stats) ? { ...globalThis.__typora.stats } : null);
    }
  } catch (err) {
    externalEvidence.probeError = String(err && err.stack || err);
  }

  runResult.externalEvidence = externalEvidence;
  runResult.externalChecks = externalChecksForCase(caseId, externalEvidence);
  return runResult;
}

function resolvePlaywright(typoraRoot) {
  const candidates = [];
  if (typoraRoot) candidates.push(path.join(typoraRoot, 'package.json'));
  candidates.push(path.join(AUDIT_ROOT, 'package.json'));
  candidates.push(path.join(discoverMainRoot(), 'package.json'));
  for (const pkgPath of candidates) {
    try {
      const req = createRequire(pkgPath);
      return req('playwright');
    } catch { /* try next */ }
  }
  throw new Error('找不到 playwright：请通过 --typora-root 指定安装了 node_modules/playwright 的 typora 目录');
}

async function collectPageResult(page, timeoutMs) {
  await page.waitForFunction(() => {
    if (globalThis.__divergenceResult) return true;
    const t = globalThis.__typora;
    if (t && t.dom && t.dom.window && t.dom.window.__divergenceResult) return true;
    if (window && window.__divergenceResult && window !== globalThis) return true;
    return false;
  }, null, { timeout: timeoutMs });
  return page.evaluate(() => {
    if (globalThis.__divergenceResult) return globalThis.__divergenceResult;
    const t = globalThis.__typora;
    if (t && t.dom && t.dom.window && t.dom.window.__divergenceResult) return t.dom.window.__divergenceResult;
    return window.__divergenceResult || null;
  });
}

async function openCaseInBrowser(browser, { url, isTypo, shimMode, caseDir, viewport, timeoutMs, typroRuntimePath, shimBundleText }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1, hasTouch: true, reducedMotion: 'reduce' });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(String(err && err.message || err)));
  await page.addInitScript(hostProbeInitScriptSource());

  if (shimMode) {
    const htmlSource = fs.readFileSync(path.join(caseDir, 'index.html'), 'utf8');
    const patched = buildShimFixtureHtml(htmlSource, shimBundleText);
    await page.route(url, (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: patched }));
  } else if (typroRuntimePath) {
    const runtimeCode = fs.readFileSync(typroRuntimePath, 'utf8');
    const htmlSource = fs.readFileSync(path.join(caseDir, 'index.html'), 'utf8');
    const scripts = extractInlineScripts(htmlSource);
    const staticHtml = stripInlineScripts(htmlSource);
    const patched = staticHtml.replace('</body>', [
      ['<script>', escapeScriptClose(runtimeCode), '</script>'].join('\n'),
      ['<script>', buildShimBootstrapCall(htmlSource, runtimeCode.includes('__installAuditShim')), '</script>'].join('\n'),
      ...scripts.map((code) => ['<script>', escapeScriptClose(runtimeCode.includes('__installAuditShim') ? buildShimScriptWrapper(code) : code), '</script>'].join('\n')),
      '</body>',
    ].join('\n'));
    await page.route(url, (route) => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: patched }));
  }
  await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
  const result = await collectPageResult(page, timeoutMs);
  await page.waitForTimeout(150);
  return { context, page, result, pageErrors };
}

export async function runSuite(rawConfig = {}) {
  const config = { ...parseArgs([]), ...rawConfig };
  const repoRoot = config.repoRoot || DEFAULT_REPO_ROOT;
  const casesRoot = path.resolve(config.casesRoot || DEFAULT_CASES_ROOT);
  const typoraRoot = config.typoraRoot ? path.resolve(config.typoraRoot) : null;
  const outDir = validateOutDir(config.out, { repoRoot, casesRoot, typoraRoot });

  const mode = config.mode || (typoraRoot ? 'both' : 'chrome-only');
  const runChrome = mode === 'both' || mode === 'chrome-only' || mode === 'audit-shim' || mode === 'build-game';
  const runTypo = mode === 'both' || mode === 'build-game';
  const runShim = mode === 'audit-shim' || config.shimInject;

  if (!config.skipLockCheck) {
    const lockPath = path.join(discoverMainRoot(), '.team', 'chrome.lock');
    if (fs.existsSync(lockPath)) throw new Error(`检测到主仓 .team/chrome.lock，按纪律拒绝启动 Chrome：${lockPath}`);
  }

  if ((runTypo || runShim) && !typoraRoot) {
    throw new Error(`mode=${mode} 需要 --typora-root 或 AUDIT_TYPORA_ROOT 指定 typora 基线目录`);
  }

  const selectedCases = (config.caseFilter && config.caseFilter.length ? CASE_IDS.filter((id) => config.caseFilter.some((f) => id === f || id.includes(f))) : CASE_IDS);
  for (const caseId of selectedCases) {
    if (!fs.existsSync(path.join(casesRoot, caseId, 'index.html'))) throw new Error(`缺少夹具 index.html: ${caseId}`);
  }

  fs.mkdirSync(outDir, { recursive: true });

  if (runTypo && !config.shimInject && !runShim) {
    for (const caseId of selectedCases) {
      await buildTypoFixtureSite({
        caseId,
        caseDir: path.join(casesRoot, caseId),
        outRoot: outDir,
        typoraRoot,
        viewport: { width: config.viewportWidth, height: config.viewportHeight },
      });
    }
  }

  let shimBundleText = null;
  if (runShim || config.shimInject) {
    if (config.shimBundle) shimBundleText = fs.readFileSync(config.shimBundle, 'utf8');
    else shimBundleText = await bundleShimWithEsbuild(typoraRoot, path.join(outDir, 'audit-shim-bundle.js'));
  }

  const mounts = [
    { prefix: '/__cases__', root: casesRoot },
  ];
  if (typoraRoot) mounts.push({ prefix: '/__typora__', root: typoraRoot });
  mounts.push({ prefix: '/__out__', root: outDir });
  const { server, base } = await startStaticServer(mounts);

  const pw = resolvePlaywright(typoraRoot);
  const launchOpts = { headless: config.headless !== false };
  if (config.chrome && config.chrome !== 'auto' && config.chrome !== true) launchOpts.executablePath = config.chrome;
  else if (process.env.CHROME) launchOpts.executablePath = process.env.CHROME;
  if (config.chromeChannel) launchOpts.channel = config.chromeChannel;

  const chromeRuns = [];
  const typoRuns = [];
  const shimRuns = [];
  const runExtraTypo = runTypo || runShim;
  const browser = await pw.chromium.launch(launchOpts);
  try {
    for (const caseId of selectedCases) {
      const caseDir = path.join(casesRoot, caseId);
      if (runChrome) {
        const url = `${base}/__cases__/${caseId}/index.html`;
        const opened = await openCaseInBrowser(browser, { url, isTypo: false, shimMode: false, caseDir, viewport: { width: config.viewportWidth, height: config.viewportHeight }, timeoutMs: config.timeoutMs });
        try {
          const r = await runExternalProbes(opened.page, caseId, opened.result, false);
          r.pageErrors = opened.pageErrors;
          r.url = url;
          chromeRuns.push(r);
        } finally {
          await opened.context.close();
        }
      }
      const effectiveShim = runShim || config.shimInject;
      if (runExtraTypo && (runTypo || effectiveShim)) {
        let url;
        if (effectiveShim || typroRuntimeArg(config)) {
          url = `${base}/__cases__/${caseId}/index.html`;
        } else {
          url = `${base}/__out__/typo-site/${caseId}/index.html`;
        }
        const opened = await openCaseInBrowser(browser, {
          url,
          isTypo: !effectiveShim,
          shimMode: effectiveShim,
          caseDir,
          viewport: { width: config.viewportWidth, height: config.viewportHeight },
          timeoutMs: config.timeoutMs,
          typroRuntimePath: typroRuntimeArg(config),
          shimBundleText,
        });
        try {
          const r = await runExternalProbes(opened.page, caseId, opened.result, !effectiveShim);
          r.pageErrors = opened.pageErrors;
          r.url = url;
          if (effectiveShim) {
            r.mode = 'audit-shim';
            shimRuns.push(r);
          } else {
            r.mode = 'typo';
            typoRuns.push(r);
          }
        } finally {
          await opened.context.close();
        }
      }
    }
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }

  const report = {
    generatedAt: new Date().toISOString(),
    mode,
    casesRoot,
    outDir,
    chrome: { cases: chromeRuns },
    typo: { cases: effectiveTypoRuns(typoRuns, shimRuns) },
  };
  const comparison = computeDivergences(report.chrome, report.typo);
  report.comparison = comparison.summary;
  const jsonPath = path.join(outDir, 'divergence-report.json');
  const mdPath = path.join(outDir, 'divergence-report.md');
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  fs.writeFileSync(mdPath, renderMarkdownReport(report, comparison), 'utf8');
  return { report, jsonPath, mdPath };
}

function typroRuntimeArg(config) {
  return config.typoRuntime || config.typroRuntime || null;
}

function effectiveTypoRuns(typoRuns, shimRuns) {
  return shimRuns.length ? shimRuns : typoRuns;
}

export async function main(argv = process.argv.slice(2)) {
  const config = parseArgs(argv);
  if (config.help) {
    console.log('Usage: node audit/tools/repro/run-divergence-cases.mjs [--mode both|chrome-only|audit-shim] [--typora-root DIR] [--chrome PATH] [--out DIR] [--typora-runtime JS] [--shim-inject] [--case id1,id2]');
    return;
  }
  if (!config.typoraRoot && (config.mode === 'both' || config.mode === 'audit-shim' || config.mode === 'build-game' || config.shimInject)) {
    config.typoraRoot = findDefaultTyporaRoot();
  }
  const { report, jsonPath, mdPath } = await runSuite(config);
  console.log(`[divergence] divergenceCount=${report.comparison.divergenceCount}`);
  console.log(`[divergence] json: ${jsonPath}`);
  console.log(`[divergence] md:   ${mdPath}`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err && err.stack ? err.stack : String(err));
    process.exitCode = 1;
  });
}
