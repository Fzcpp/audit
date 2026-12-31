// PR scope-guard：比对 PR diff 文件清单与 PR 正文声明的 Scope。
//
// 路径口径（ADR-027/ADR-033 仓根即 audit 内容根）：
// - 改动文件与声明 glob 一律使用仓库根相对路径（src/**、tools/** 等），无外层前缀；
// - 归一化只做斜杠/分隔符规范化，绝不剥离 `audit/`（若路径带 `audit/`，它就是字面目录名，按原样匹配）；
// - `..` 路径段与绝对路径一律拒绝（fail-closed）。
//
// 纯函数（parseDeclaredScope / checkScope）不做任何 I/O，可被单测直接 import；
// CLI 入口只负责取数（--files / --body-file / --scope / 环境变量）与退出码。
//
// 退出码：0 = 全部文件落在声明 scope 内且无污染类文件；1 = 超出声明 scope、
// 污染类文件混入、声明缺失或文件清单为空（空清单多半是取数失败，必须失败而不是假绿）。

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// 污染类文件：即使声明了 scope 也必须拦截（构建产物、缓存、日志、Tower 协议区）。
const POLLUTION_PATTERNS = [
  '**/out/**',
  '**/verify-output/**',
  '**/.cache/**',
  '**/node_modules/**',
  '**/target/**',
  '**/.tower/**',
  '*.log',
  '**/*.log',
  'out/**',
  'verify-output/**',
];

const normalizePath = (p) => String(p ?? '')
  .replace(/\\/g, '/')
  .replace(/^\.\//, '')
  .replace(/\/{2,}/g, '/')
  .trim();

// 仅做仓库根相对路径规范化，不剥离任何前缀；`audit/` 若出现仅作字面目录名原样保留。
// 保留导出别名以兼容既有 import，语义等同 normalizePath。
export const stripAuditPrefix = (p) => normalizePath(p);

const isUnsafeRepoPath = (p) => {
  const normalized = normalizePath(p);
  return normalized.startsWith('/')
    || /^[A-Za-z]:/.test(normalized)
    || normalized.split('/').includes('..');
};

// 把 glob（含 **、*、?）转成锚定首尾的 RegExp；不写 glob 库，保持零依赖（【代码实证】本仓零外部依赖）。
export const globToRegExp = (pattern) => {
  const p = stripAuditPrefix(pattern);
  let re = '^';
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '*') {
      if (p[i + 1] === '*') {
        // `**/` 匹配任意层目录（含零层）；裸 `**` 匹配任意字符（含 `/`）。
        if (p[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(re + '$');
};

export const matchGlob = (pattern, file) =>
  globToRegExp(pattern).test(stripAuditPrefix(file));

export const isPollutionFile = (file) =>
  POLLUTION_PATTERNS.some((pattern) => matchGlob(pattern, file));

// 从 PR 正文 Scope 段解析声明路径：支持 `## Scope` 标题下任意行中的反引号包裹路径或裸路径 token。
// 无 Scope 段或段内无可解析路径时返回空数组（调用方据此失败，要求作者补声明）。
export const parseDeclaredScope = (body) => {
  const text = String(body ?? '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const out = [];
  let inScope = false;
  for (const line of lines) {
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      inScope = /\bscope\b/i.test(heading[1]);
      continue;
    }
    if (!inScope) continue;
    // 反引号路径优先（模板写法），其次裸 token（去掉行首列表符号与空白）。
    const backticked = [...line.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
    const cleaned = line.replace(/^[\s>*\-+]*/, '').trim();
    const tokens = cleaned.length && !backticked.length
      ? cleaned.split(/\s+/).filter((t) => /[/]/.test(t) && !/^(https?:|#)/i.test(t))
      : [];
    for (const token of [...backticked, ...tokens]) {
      const p = normalizePath(token.split(/\s+/)[0]);
      if (p && !/^(mission|m\d+|base|commit)/i.test(p)) out.push(p);
    }
  }
  return [...new Set(out)];
};

// 核心比对（纯函数）：changedFiles 为仓库根相对路径清单，declaredScope 为声明 glob 清单。
// 返回 { ok, violations, pollution, unmatched }，只汇报事实不做 I/O。
export const checkScope = ({ changedFiles = [], declaredScope = [] } = {}) => {
  const files = changedFiles.map(stripAuditPrefix).filter(Boolean);
  const declared = declaredScope.map(stripAuditPrefix).filter(Boolean);
  const pollution = files.filter(isPollutionFile);
  const unmatched = files.filter(
    (file) => !declared.some((pattern) => globToRegExp(pattern).test(file)),
  );
  const unsafeFiles = files.filter(isUnsafeRepoPath);
  const unsafeDeclared = declared.filter(isUnsafeRepoPath);
  const violations = [];
  if (!files.length) violations.push('changedFiles 为空：未取到 PR diff 文件清单，视为取数失败，不予放行');
  if (!declared.length) violations.push('declaredScope 为空：PR 正文缺少 Scope 段声明（或声明不可解析），请按模板补齐后重跑');
  for (const f of unsafeFiles) violations.push(`非法路径 ${f}：拒绝含 '..' 路径段或绝对路径`);
  for (const p of unsafeDeclared) violations.push(`非法声明路径 ${p}：Scope 声明不得含 '..' 路径段或绝对路径`);
  return { ok: violations.length === 0 && unmatched.length === 0 && pollution.length === 0, violations, unmatched, pollution };
};

const optionValue = (argv, name) => {
  const idx = argv.indexOf(name);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : null;
};

const readMaybeFile = (path) => (path ? readFileSync(path, 'utf8') : null);

const parseArgs = (argv) => ({
  filesFile: optionValue(argv, '--files-file'),
  bodyFile: optionValue(argv, '--body-file') ?? process.env.PR_BODY_FILE ?? null,
  scopeArg: optionValue(argv, '--scope'),
  filesArg: optionValue(argv, '--files'),
});

const main = () => {
  const args = parseArgs(process.argv.slice(2));

  let changedFiles = [];
  if (args.filesFile) {
    changedFiles = readFileSync(args.filesFile, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } else if (args.filesArg) {
    changedFiles = args.filesArg.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (process.env.PR_CHANGED_FILES) {
    changedFiles = process.env.PR_CHANGED_FILES.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  }

  const body = readMaybeFile(args.bodyFile) ?? process.env.PR_BODY ?? '';
  const declaredScope = args.scopeArg
    ? args.scopeArg.split(',').map((s) => s.trim()).filter(Boolean)
    : parseDeclaredScope(body);

  const result = checkScope({ changedFiles, declaredScope });
  console.log('[pr-gate] scope-check');
  console.log(`[pr-gate] changedFiles=${changedFiles.length} declaredScope=${declaredScope.length}`);
  for (const v of result.violations) console.log(`[pr-gate] VIOLATION ${v}`);
  for (const f of result.pollution) console.log(`[pr-gate] POLLUTION ${f}（污染类文件，任何 scope 声明都不放行）`);
  for (const f of result.unmatched) console.log(`[pr-gate] OUT-OF-SCOPE ${f}（不在 PR 正文 Scope 声明内）`);
  if (result.ok) console.log('[pr-gate] PASS：全部改动文件落在声明 scope 内，无污染类文件');
  process.exitCode = result.ok ? 0 : 1;
};

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main();
