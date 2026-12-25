import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_GAMES = ['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep'];
export const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const TOP_EXCLUDED_DIRS = new Set(['node_modules', 'site', 'dist', 'build', 'out', 'demo']);
const NESTED_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'site', 'coverage']);
const SOURCE_FILE_RE = /\.(?:[cm]?js|ts)$/i;
const CSS_FILE_RE = /\.css$/i;
const TWO_TOKEN_ESBUILD_FLAGS = new Set(['--outfile', '--outdir', '--target', '--format', '--platform', '--tsconfig', '--tsconfig-raw']);

export function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

function isPathInsideDir(dir, candidate) {
  const rel = path.relative(dir, candidate);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function joinInsideDir(dir, rel) {
  const absDir = path.resolve(dir);
  const abs = path.resolve(absDir, String(rel));
  return isPathInsideDir(absDir, abs) ? abs : null;
}

function stripHtmlComments(text) {
  return String(text).replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
}

export function isNonEmptyDir(dir) {
  try {
    return fs.statSync(dir).isDirectory() && fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count += 1;
    idx += needle.length;
  }
  return count;
}

function lineAtOffset(text, offset) {
  return countOccurrences(text.slice(0, offset), '\n') + 1;
}

function cleanUrlRef(url) {
  if (!url) return null;
  const trimmed = url.trim();
  if (/^(?:data:|https?:|\/\/|#)/i.test(trimmed)) return null;
  const noHash = trimmed.split('#')[0].split('?')[0];
  try {
    return decodeURIComponent(noHash);
  } catch {
    return noHash;
  }
}

function parseTagAttrs(tagOpenText) {
  const attrs = {};
  const re = /([a-zA-Z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = re.exec(tagOpenText)) !== null) {
    const name = m[1].toLowerCase();
    const value = m[3] ?? m[4] ?? m[5] ?? '';
    if (!(name in attrs)) attrs[name] = value;
  }
  return attrs;
}

function parseHtmlResources(htmlText) {
  const withoutComments = stripHtmlComments(htmlText);
  const scripts = [];
  const stylesheets = [];
  const inlineScripts = [];
  const inlineStyles = [];

  const scriptRe = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;
  let sm;
  while ((sm = scriptRe.exec(withoutComments)) !== null) {
    const openMatch = sm[0].match(/^<script\b[^>]*>/i);
    const openText = openMatch ? openMatch[0] : '<script>';
    const attrs = parseTagAttrs(openText);
    const contentStart = sm.index + openText.length;
    if (attrs.src !== undefined) {
      scripts.push({
        src: attrs.src,
        cleanSrc: cleanUrlRef(attrs.src),
        type: attrs.type || 'classic',
        line: lineAtOffset(htmlText, sm.index),
      });
    } else {
      inlineScripts.push({
        index: inlineScripts.length,
        line: lineAtOffset(htmlText, contentStart),
        code: sm[1] || '',
      });
    }
  }

  const linkRe = /<link\b[^>]*>/gi;
  let lm;
  while ((lm = linkRe.exec(withoutComments)) !== null) {
    const attrs = parseTagAttrs(lm[0]);
    if (String(attrs.rel || '').toLowerCase().split(/\s+/).includes('stylesheet') && attrs.href) {
      stylesheets.push({
        href: attrs.href,
        cleanHref: cleanUrlRef(attrs.href),
        line: lineAtOffset(htmlText, lm.index),
      });
    }
  }

  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
  let tm;
  while ((tm = styleRe.exec(withoutComments)) !== null) {
    const openMatch = tm[0].match(/^<style\b[^>]*>/i);
    const openText = openMatch ? openMatch[0] : '<style>';
    const contentStart = tm.index + openText.length;
    inlineStyles.push({
      index: inlineStyles.length,
      line: lineAtOffset(htmlText, contentStart),
      css: tm[1] || '',
    });
  }

  const stripped = withoutComments
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, '');
  const tagRe = /<([a-zA-Z][\w:-]*)(?:\s[^<>]*?)?\/?>/g;
  let staticHtmlElementCount = 0;
  let tagMatch;
  while ((tagMatch = tagRe.exec(stripped)) !== null) {
    if (!/^!/.test(tagMatch[1])) staticHtmlElementCount += 1;
  }

  return { scripts, stylesheets, inlineScripts, inlineStyles, staticHtmlElementCount };
}

function getMainRootFromGit(auditDir) {
  // 在 audit 外层探测：主工作树的 audit/ 自带独立 .git，在 audit 内探测会把 common-dir 指回 audit 自己
  const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: path.dirname(auditDir),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!commonDir) throw new Error('git rev-parse --git-common-dir returned empty path');
  return path.dirname(commonDir);
}

function inspectGamesRoot(candidate, requiredGames) {
  const abs = path.resolve(candidate);
  const missing = [];
  if (!isNonEmptyDir(abs)) {
    for (const id of requiredGames) missing.push(id);
    return { ok: false, gamesRoot: abs, missing, reason: 'games root does not exist or is empty' };
  }
  for (const id of requiredGames) {
    const joined = joinInsideDir(abs, id);
    if (!joined || !isNonEmptyDir(joined)) missing.push(id);
  }
  return {
    ok: missing.length === 0,
    gamesRoot: abs,
    missing,
    reason: missing.length ? 'game directories missing or empty (possibly uninitialized submodule)' : null,
  };
}

function formatGamesRootError(prefix, attempts, requiredGames) {
  const lines = [`${prefix} (required games: ${requiredGames.join(', ')})`];
  for (const a of attempts) {
    lines.push(`- ${a.gamesRoot}: ${a.reason || 'invalid'}; missing=${a.missing.length ? a.missing.join(', ') : '(none)'}`);
  }
  return new Error(lines.join('\n'));
}

export function resolveGamesRoot(cliArg, options = {}) {
  const requiredGames = Array.isArray(options.requiredGames) && options.requiredGames.length > 0
    ? options.requiredGames
    : DEFAULT_GAMES;
  const auditDir = path.resolve(options.auditDir || AUDIT_DIR);
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  const attempts = [];

  const explicit = (raw, label) => {
    if (!raw || !String(raw).trim()) return null;
    const candidate = path.resolve(cwd, String(raw).trim());
    const res = inspectGamesRoot(candidate, requiredGames);
    if (!res.ok) {
      throw formatGamesRootError(`Explicit games root (${label}) is invalid`, [res], requiredGames);
    }
    return res.gamesRoot;
  };

  const fromCli = explicit(cliArg, 'CLI --games-root');
  if (fromCli) return fromCli;
  const fromEnv = explicit(env.AUDIT_GAMES_ROOT, 'env AUDIT_GAMES_ROOT');
  if (fromEnv) return fromEnv;

  const siblingGames = path.resolve(auditDir, '..', 'games');
  const siblingCheck = inspectGamesRoot(siblingGames, requiredGames);
  const clashMarkerOk = isNonEmptyDir(path.join(siblingGames, 'clash-royale'));
  if (siblingCheck.ok && clashMarkerOk) return siblingCheck.gamesRoot;
  attempts.push({ ...siblingCheck, reason: siblingCheck.ok ? 'clash-royale marker directory missing or empty' : siblingCheck.reason });

  try {
    const mainRoot = getMainRootFromGit(auditDir);
    const mainGames = path.join(mainRoot, 'games');
    const mainCheck = inspectGamesRoot(mainGames, requiredGames);
    if (mainCheck.ok) return mainCheck.gamesRoot;
    attempts.push(mainCheck);
  } catch (err) {
    attempts.push({ gamesRoot: '<git rev-parse --git-common-dir>', missing: requiredGames.slice(), reason: String(err.message || err) });
  }

  throw formatGamesRootError('Unable to resolve games root by CLI > AUDIT_GAMES_ROOT > sibling ../games > git common dir', attempts, requiredGames);
}

export function resolveTyporaRoot(cliArg, options = {}) {
  const auditDir = path.resolve(options.auditDir || AUDIT_DIR);
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  const hasMarker = (dir) => isNonEmptyDir(dir) && fs.existsSync(path.join(dir, 'package.json'));

  const fromExplicit = (raw) => {
    if (!raw || !String(raw).trim()) return null;
    const abs = path.resolve(cwd, String(raw).trim());
    if (!hasMarker(abs)) throw new Error(`Invalid typora root (missing package.json marker): ${abs}`);
    return abs;
  };
  const cli = fromExplicit(cliArg);
  if (cli) return cli;
  const fromEnv = fromExplicit(env.AUDIT_TYPORA_ROOT);
  if (fromEnv) return fromEnv;

  const sibling = path.resolve(auditDir, '..', 'typora-wt-audit');
  if (hasMarker(sibling)) return sibling;
  const mainRoot = getMainRootFromGit(auditDir);
  const fallback = path.join(mainRoot, 'typora-wt-audit');
  if (hasMarker(fallback)) return fallback;
  throw new Error(`Unable to resolve typora-wt-audit root; tried ${sibling} and ${fallback}`);
}

function parseEsbuildBuildScripts(pkg) {
  const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const commands = [];
  if (typeof scripts.build === 'string') commands.push(scripts.build);
  for (const key of Object.keys(scripts).sort()) {
    if (key.startsWith('build:') && typeof scripts[key] === 'string') commands.push(scripts[key]);
  }
  const buildEntries = [];
  for (const command of commands) {
    const segments = command.split(/&&|;|\|\|/);
    for (const seg of segments) {
      if (!/\besbuild\b/.test(seg)) continue;
      const rawTokens = seg.trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
      const tokens = rawTokens.map((t) => t.replace(/^['"]|['"]$/g, ''));
      let outfile = null;
      let outdir = null;
      const positionals = [];
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t === 'esbuild' || t.endsWith('/esbuild') || t.endsWith('\\esbuild')) continue;
        if (t === '--outfile' && tokens[i + 1]) {
          outfile = tokens[++i];
          continue;
        }
        if (t.startsWith('--outfile=')) {
          outfile = t.slice('--outfile='.length);
          continue;
        }
        if (t === '--outdir' && tokens[i + 1]) {
          outdir = tokens[++i];
          continue;
        }
        if (t.startsWith('--outdir=')) {
          outdir = t.slice('--outdir='.length);
          continue;
        }
        if (t.startsWith('--')) {
          if (TWO_TOKEN_ESBUILD_FLAGS.has(t) && tokens[i + 1] && !tokens[i + 1].startsWith('--')) i += 1;
          continue;
        }
        positionals.push(t);
      }
      for (const entry of positionals) {
        const cleanEntry = toPosix(path.posix.normalize(cleanUrlRef(entry) || entry)).replace(/^\.\//, '');
        const cleanOutfile = outfile ? toPosix(path.posix.normalize(cleanUrlRef(outfile) || outfile)).replace(/^\.\//, '') : null;
        const cleanOutdir = outdir ? toPosix(path.posix.normalize(cleanUrlRef(outdir) || outdir)).replace(/^\.\//, '') : null;
        buildEntries.push({
          entry: cleanEntry,
          outfile: cleanOutfile,
          outdir: cleanOutdir,
          outfileBase: cleanOutfile ? path.posix.basename(cleanOutfile) : null,
          command: command.trim(),
        });
      }
    }
  }
  return buildEntries;
}

function walkFiles(absDir, relDir, predicate, skipDirNames) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true }).slice().sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return out;
  }
  for (const ent of entries) {
    const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
    const abs = path.join(absDir, ent.name);
    if (ent.isDirectory()) {
      if (skipDirNames.has(ent.name)) continue;
      out.push(...walkFiles(abs, rel, predicate, skipDirNames));
    } else if (ent.isFile() && predicate(rel)) {
      out.push(rel);
    }
  }
  return out;
}

export function readGameSourceManifest(gameDir) {
  const absGameDir = path.resolve(gameDir);
  if (!isNonEmptyDir(absGameDir)) {
    throw new Error(`Game directory does not exist or is empty: ${absGameDir}`);
  }

  const lowpolyPath = path.join(absGameDir, 'lowpoly.json');
  const packagePath = path.join(absGameDir, 'package.json');
  const lowpoly = fs.existsSync(lowpolyPath) ? readJsonSafe(lowpolyPath) : null;
  const pkg = fs.existsSync(packagePath) ? readJsonSafe(packagePath) : null;

  const htmlFilesToRead = [];
  if (lowpoly && typeof lowpoly.entry === 'string' && lowpoly.entry.endsWith('.html')) {
    const entryAbs = joinInsideDir(absGameDir, lowpoly.entry);
    if (entryAbs && fs.existsSync(entryAbs) && fs.statSync(entryAbs).isFile()) {
      htmlFilesToRead.push(toPosix(lowpoly.entry));
    }
  }
  if (fs.existsSync(path.join(absGameDir, 'game.html')) && !htmlFilesToRead.includes('game.html')) {
    htmlFilesToRead.push('game.html');
  }
  if (fs.existsSync(path.join(absGameDir, 'index.html')) && !htmlFilesToRead.includes('index.html')) {
    htmlFilesToRead.push('index.html');
  }
  if (htmlFilesToRead.length === 0) {
    throw new Error(`No entry HTML (game.html/index.html or lowpoly.json entry) found in ${absGameDir}`);
  }

  const entryHtmlRel = (lowpoly && typeof lowpoly.entry === 'string' && htmlFilesToRead.includes(toPosix(lowpoly.entry)))
    ? toPosix(lowpoly.entry)
    : (htmlFilesToRead.includes('game.html') ? 'game.html' : htmlFilesToRead[0]);

  const htmlResourcesByFile = {};
  for (const rel of htmlFilesToRead) {
    const abs = joinInsideDir(absGameDir, rel);
    if (!abs) continue;
    const text = fs.readFileSync(abs, 'utf8');
    htmlResourcesByFile[rel] = parseHtmlResources(text);
  }

  const buildEntries = parseEsbuildBuildScripts(pkg).map((b) => ({
    ...b,
    entryExists: (() => { const abs = joinInsideDir(absGameDir, b.entry); return abs !== null && fs.existsSync(abs); })(),
  }));

  const scriptMappings = [];
  for (const htmlRel of htmlFilesToRead) {
    for (const s of htmlResourcesByFile[htmlRel].scripts) {
      if (!s.cleanSrc) {
        scriptMappings.push({ htmlFile: htmlRel, htmlSrc: s.src, scriptType: s.type, line: s.line, kind: 'external', sourceFiles: [], note: 'non-local script URL skipped' });
        continue;
      }
      const cleanRel = toPosix(path.posix.normalize(s.cleanSrc)).replace(/^\.\//, '');
      const topDir = cleanRel.split('/')[0];
      const scriptAbs = joinInsideDir(absGameDir, cleanRel);
      const existsAtRoot = scriptAbs !== null && fs.existsSync(scriptAbs);
      const inOutputDir = TOP_EXCLUDED_DIRS.has(topDir);
      if (existsAtRoot && SOURCE_FILE_RE.test(cleanRel) && !inOutputDir) {
        scriptMappings.push({
          htmlFile: htmlRel,
          htmlSrc: s.src,
          scriptType: s.type,
          line: s.line,
          kind: 'source-file',
          bundleOutfile: null,
          sourceFiles: [cleanRel],
          note: null,
        });
        continue;
      }
      let matches = buildEntries.filter((b) => b.entryExists && b.outfile === cleanRel);
      let matchBasis = 'outfile-exact';
      if (matches.length === 0) {
        const base = path.posix.basename(cleanRel);
        matches = buildEntries.filter((b) => b.entryExists && b.outfileBase === base);
        matchBasis = 'outfile-basename';
      }
      if (matches.length === 0) {
        matches = buildEntries.filter((b) => b.entryExists);
        matchBasis = matches.length === 1 ? 'single-build-entry-fallback' : 'unresolved';
        if (matches.length !== 1) matches = [];
      }
      if (matches.length > 0) {
        const note = matchBasis === 'outfile-basename' && cleanRel !== matches[0].outfile
          ? `HTML 引用 ${cleanRel}（由 stage-site 从 ${matches[0].outfile} 拷贝），对应 esbuild 源码入口 ${matches[0].entry}`
          : `HTML 引用打包产物 ${cleanRel}，对应 esbuild 源码入口`;
        scriptMappings.push({
          htmlFile: htmlRel,
          htmlSrc: s.src,
          scriptType: s.type,
          line: s.line,
          kind: 'build-bundle',
          bundleOutfile: matches[0].outfile,
          sourceFiles: matches.map((m) => m.entry),
          note,
        });
      } else {
        scriptMappings.push({
          htmlFile: htmlRel,
          htmlSrc: s.src,
          scriptType: s.type,
          line: s.line,
          kind: existsAtRoot && inOutputDir ? 'bundle-in-output-dir-unmapped' : 'unresolved',
          bundleOutfile: inOutputDir ? cleanRel : null,
          sourceFiles: [],
          note: '未能映射到源码入口，不计入生产源码候选',
        });
      }
    }
  }

  const entrySourceFiles = [];
  for (const m of scriptMappings) {
    for (const f of m.sourceFiles) {
      if (!entrySourceFiles.includes(f)) entrySourceFiles.push(f);
    }
  }
  entrySourceFiles.sort();

  const sourceDirSet = new Set();
  let includeRootSourceFiles = false;
  for (const f of entrySourceFiles) {
    const parts = f.split('/');
    if (parts.length > 1) sourceDirSet.add(parts[0]);
    else includeRootSourceFiles = true;
  }
  for (const stdDir of ['src', 'ui']) {
    if (isNonEmptyDir(path.join(absGameDir, stdDir))) sourceDirSet.add(stdDir);
  }
  const sourceDirs = Array.from(sourceDirSet).filter((d) => !TOP_EXCLUDED_DIRS.has(d) && d !== 'tools').sort();

  const bundleOutputs = new Set(buildEntries.map((b) => b.outfile).filter(Boolean));
  const isProdSourceFile = (rel) => {
    if (!SOURCE_FILE_RE.test(rel) || rel.endsWith('.d.ts')) return false;
    if (/\.(?:test|spec)\.[cm]?[jt]s$/i.test(rel)) return false;
    if (bundleOutputs.has(rel)) return false;
    return true;
  };

  const candidateSet = new Set();
  for (const dir of sourceDirs) {
    for (const rel of walkFiles(path.join(absGameDir, dir), dir, isProdSourceFile, NESTED_SKIP_DIRS)) {
      candidateSet.add(rel);
    }
  }
  if (includeRootSourceFiles) {
    for (const name of fs.readdirSync(absGameDir).slice().sort()) {
      const rel = name;
      if (isProdSourceFile(rel) && fs.existsSync(path.join(absGameDir, rel)) && fs.statSync(path.join(absGameDir, rel)).isFile()) {
        candidateSet.add(rel);
      }
    }
  }
  const entriesInExcludedTopDir = [];
  for (const entry of entrySourceFiles) {
    const topDir = entry.split('/')[0];
    if (TOP_EXCLUDED_DIRS.has(topDir) && !candidateSet.has(entry)) {
      candidateSet.add(entry);
      entriesInExcludedTopDir.push(entry);
    }
  }
  const candidateFiles = Array.from(candidateSet).sort();

  const cssSet = new Set();
  for (const htmlRel of htmlFilesToRead) {
    for (const link of htmlResourcesByFile[htmlRel].stylesheets) {
      if (!link.cleanHref) continue;
      const rel = toPosix(path.posix.normalize(link.cleanHref)).replace(/^\.\//, '');
      const cssAbs = joinInsideDir(absGameDir, rel);
      if (cssAbs && CSS_FILE_RE.test(rel) && fs.existsSync(cssAbs) && fs.statSync(cssAbs).isFile()) {
        cssSet.add(rel);
      }
    }
  }
  for (const cssDir of ['ui', 'src']) {
    if (!isNonEmptyDir(path.join(absGameDir, cssDir))) continue;
    for (const rel of walkFiles(path.join(absGameDir, cssDir), cssDir, (r) => CSS_FILE_RE.test(r), NESTED_SKIP_DIRS)) {
      cssSet.add(rel);
    }
  }
  for (const name of fs.readdirSync(absGameDir).slice().sort()) {
    if (CSS_FILE_RE.test(name) && fs.existsSync(path.join(absGameDir, name)) && fs.statSync(path.join(absGameDir, name)).isFile()) {
      cssSet.add(name);
    }
  }
  const cssFiles = Array.from(cssSet).sort();

  const inlineStyles = [];
  const inlineScripts = [];
  for (const htmlRel of htmlFilesToRead) {
    for (const st of htmlResourcesByFile[htmlRel].inlineStyles) {
      inlineStyles.push({ file: htmlRel, index: st.index, line: st.line, css: st.css });
    }
    for (const sc of htmlResourcesByFile[htmlRel].inlineScripts) {
      inlineScripts.push({ file: htmlRel, index: sc.index, line: sc.line, code: sc.code });
    }
  }

  const notes = [];
  const hasDemoBundle = buildEntries.some((b) => b.outfile && b.outfile.split('/')[0] === 'demo')
    && isNonEmptyDir(path.join(absGameDir, 'demo'));
  if (hasDemoBundle) {
    const srcDemoEntries = entrySourceFiles.filter((f) => f.startsWith('src/demo/'));
    notes.push(
      `顶层 demo/ 是 esbuild 打包输出目录（${buildEntries.filter((b) => b.outfile && b.outfile.startsWith('demo/')).map((b) => `${b.entry} -> ${b.outfile}`).join('；')}），已作为构建产物排除；` +
      `生产源码入口为 ${entrySourceFiles.join(', ') || '(未解析到)'}${srcDemoEntries.length ? `（其中 ${srcDemoEntries.join(', ')} 虽位于 src/demo/ 子目录但属于生产源码，予以保留）` : ''}。`
    );
  }
  if (entriesInExcludedTopDir.length > 0) {
    notes.push(`注意：以下来源文件位于默认排除的顶层目录内，但因生产入口确实指向它们而显式保留：${entriesInExcludedTopDir.join(', ')}`);
  }
  const unresolvedScripts = scriptMappings.filter((m) => m.kind === 'unresolved' || m.kind === 'bundle-in-output-dir-unmapped');
  for (const u of unresolvedScripts) {
    notes.push(`HTML 脚本 ${u.htmlSrc}（${u.htmlFile}）未能映射到生产源码文件（${u.kind}），已在 manifest 标注。`);
  }

  let gitCommit = null;
  let gitCommitError = null;
  try {
    gitCommit = execFileSync('git', ['-C', absGameDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim() || null;
  } catch (err) {
    gitCommitError = String(err && err.message ? err.message : err).split('\n')[0].slice(0, 200);
  }

  const gameHtmlAbs = path.join(absGameDir, 'game.html');
  const gameHtmlText = fs.existsSync(gameHtmlAbs) ? fs.readFileSync(gameHtmlAbs, 'utf8') : null;
  const gameHtmlInfo = gameHtmlText !== null
    ? { exists: true, lineCount: lineAtOffset(gameHtmlText, gameHtmlText.length) }
    : { exists: false, lineCount: 0 };

  return {
    gameDir: absGameDir,
    id: (lowpoly && lowpoly.id) || path.basename(absGameDir),
    lowpolyId: lowpoly && lowpoly.id ? lowpoly.id : null,
    lowpolyEntry: lowpoly && typeof lowpoly.entry === 'string' ? lowpoly.entry : null,
    typoraEnabled: Boolean(lowpoly && lowpoly.typora),
    entry: (lowpoly && lowpoly.entry) || entryHtmlRel,
    htmlEntry: entryHtmlRel,
    htmlFilesRead: htmlFilesToRead.slice().sort(),
    gameHtml: gameHtmlInfo,
    primaryBuildEntry: entrySourceFiles[0] || (buildEntries.find((b) => b.entryExists) || {}).entry || null,
    buildEntries,
    htmlScripts: htmlFilesToRead.flatMap((htmlRel) => htmlResourcesByFile[htmlRel].scripts.map((s) => ({
      htmlFile: htmlRel, src: s.src, cleanSrc: s.cleanSrc, type: s.type, line: s.line,
    }))),
    scriptMappings,
    sourceDirs,
    candidateDirs: sourceDirs.slice(),
    candidateFiles,
    excludedTopLevelDirs: Array.from(TOP_EXCLUDED_DIRS).sort(),
    excludedNestedDirNames: Array.from(NESTED_SKIP_DIRS).sort(),
    entriesInExcludedTopDir,
    productionEntryInTopDemo: entrySourceFiles.some((f) => f.startsWith('demo/')),
    cssFiles,
    inlineStyles,
    inlineScripts,
    staticHtmlElementCounts: Object.fromEntries(htmlFilesToRead.map((h) => [h, htmlResourcesByFile[h].staticHtmlElementCount])),
    packageScripts: pkg && pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {},
    gitCommit,
    gitCommitError,
    notes,
  };
}
