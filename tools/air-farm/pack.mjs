// air-farm 打包与分片纯函数辅助：jobId 白名单、远端路径不变量、测试发现与确定性分片。
// 仅使用 Node 20 标准库；本模块 import 零副作用，不访问网络、不启动子进程。

import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export const REMOTE_ROOT = '/tmp/air1-farm';
export const JOB_ID_RE = /^[a-z0-9][a-z0-9-]{0,46}$/;
export const DEFAULT_INCLUDE = ['src', 'tools', 'test', 'crates', 'package.json'];
export const DEFAULT_PACK_EXTS = Object.freeze([
  '.mjs', '.js', '.cjs', '.json', '.wasm', '.rs', '.css', '.html', '.toml', '.txt',
]);
export const SKIP_DIRS = new Set([
  'node_modules', 'out', 'reports', '.git', 'target', 'verify-output', '.cache',
]);

export function assertSafeJobId(id) {
  if (typeof id !== 'string' || !JOB_ID_RE.test(id)) {
    throw new Error(`unsafe job id (expect /^[a-z0-9][a-z0-9-]{0,46}$/): ${JSON.stringify(id)}`);
  }
  return id;
}

export function makeJobId(prefix, nowMs) {
  const ms = Number(nowMs);
  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error(`makeJobId: invalid nowMs ${String(nowMs)}`);
  }
  const cleanPrefix = String(prefix ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'job';
  const suffix = Math.floor(ms).toString(36);
  let candidate = `${cleanPrefix}-${suffix}`.slice(0, 47).replace(/-+$/, '');
  if (!/^[a-z0-9]/.test(candidate)) candidate = `j${candidate}`.slice(0, 47).replace(/-+$/, '');
  return assertSafeJobId(candidate);
}

export function remoteJobDir(id) {
  assertSafeJobId(id);
  const computed = `${REMOTE_ROOT}/jobs/${id}`;
  if (computed !== `${REMOTE_ROOT}/jobs/` + id || path.posix.dirname(computed) !== `${REMOTE_ROOT}/jobs`) {
    throw new Error(`remoteJobDir invariant violated for ${JSON.stringify(id)}`);
  }
  return computed;
}

export function assertSafeRelPath(rel) {
  if (typeof rel !== 'string' || !rel || !/^[A-Za-z0-9._/-]+$/.test(rel) || rel.includes('\\') || rel.startsWith('/')) {
    throw new Error(`unsafe relative path: ${JSON.stringify(rel)}`);
  }
  if (/^[A-Za-z]:/.test(rel)) {
    throw new Error(`unsafe relative path (drive letter): ${JSON.stringify(rel)}`);
  }
  const segments = rel.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('-')) {
      throw new Error(`unsafe relative path segment in ${JSON.stringify(rel)}`);
    }
  }
  return rel;
}

const toPosix = (p) => String(p).split(path.sep).join('/');

function walkFiles(rootDir, { matchFile, skipDirs = SKIP_DIRS, onFile } = {}) {
  const out = [];
  if (!rootDir || !safeIsDir(rootDir)) return out;
  const visit = (absDir, relDir) => {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const name = entry.name;
      const rel = relDir ? `${relDir}/${name}` : name;
      const abs = path.join(absDir, name);
      if (entry.isDirectory()) {
        if (skipDirs.has(name)) continue;
        visit(abs, rel);
      } else if (entry.isFile()) {
        if (!matchFile || matchFile(rel, name, abs)) {
          out.push(rel);
          if (onFile) onFile(rel, abs);
        }
      }
    }
  };
  visit(rootDir, '');
  return out.sort();
}

function safeIsDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function collectTestFiles(testRootDir) {
  return walkFiles(testRootDir, {
    matchFile: (_rel, name) => name.endsWith('.test.mjs'),
  });
}

const globToRegExp = (pattern) => {
  let re = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**` spans path separators. As a whole segment (`**/`, `/**`, `/**/` or the
        // entire pattern) it may also match zero segments, so `test/**/x` matches
        // `test/x` and `**/*.test.mjs` matches a top-level file (M728).
        const prevSlash = i === 0 || pattern[i - 1] === '/';
        const next = pattern[i + 2];
        const nextSlashOrEnd = next === undefined || next === '/';
        if (prevSlash && nextSlashOrEnd && next === '/') {
          re += '(?:.*/)?';
          i += 2; // consume `**/`; the loop increment moves past the slash
        } else {
          // Bare `**`, trailing `a/**` (the already-emitted `/` still requires a
          // separator, so `a` alone does not match) and in-segment runs all span `/`.
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`${re}$`);
};

export function normalizePatterns(patterns) {
  if (patterns == null || patterns === '') return [];
  const list = Array.isArray(patterns) ? patterns : String(patterns).split(',');
  return list.map((p) => String(p).trim().replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
}

export function matchesPattern(relFile, rawPattern) {
  const f = toPosix(relFile).replace(/^\.\//, '');
  const p = String(rawPattern).trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p) return false;
  if (p.includes('*') || p.includes('?')) {
    const re = globToRegExp(p);
    return re.test(f) || (f.startsWith('test/') && re.test(f.slice('test/'.length)));
  }
  const cleanP = p.replace(/\/+$/, '');
  return f === cleanP
    || f.startsWith(`${cleanP}/`)
    || f.startsWith(`${cleanP}.`)
    || f.startsWith(`test/${cleanP}/`)
    || f === `test/${cleanP}`;
}

export function filterFilesByPatterns(files, patterns) {
  const pats = normalizePatterns(patterns);
  if (!pats.length) return [...files];
  return files.filter((f) => pats.some((p) => matchesPattern(f, p)));
}

// 确定性轮询分片：保持给定顺序依次分配到 n 个桶，纯函数、不改入参；
// 返回恰好 n 个数组（空输入返回 n 个空数组），各桶长度差 ≤1，无丢失无新增。
export function splitShards(files, n) {
  if (!Array.isArray(files)) {
    throw new TypeError('splitShards: files must be an array');
  }
  if (!Number.isInteger(n) || n < 1) {
    throw new RangeError(`splitShards: n must be a positive integer, got ${String(n)}`);
  }
  const shards = Array.from({ length: n }, () => []);
  files.forEach((file, idx) => {
    shards[idx % n].push(file);
  });
  return shards;
}

export function collectPackFiles(localDir, include = DEFAULT_INCLUDE, options = {}) {
  const maxPackMb = options.maxPackMb ?? 64;
  const maxFileBytes = options.maxFileBytes ?? 4 * 1024 * 1024;
  const exts = new Set(options.exts || DEFAULT_PACK_EXTS);
  if (!Number.isFinite(maxPackMb) || maxPackMb <= 0) {
    throw new Error(`collectPackFiles: invalid maxPackMb ${String(maxPackMb)}`);
  }
  const includeList = Array.isArray(include) ? include : [include];
  const files = new Set();
  for (const rawEntry of includeList) {
    const entry = toPosix(String(rawEntry)).replace(/^\.\//, '').replace(/\/+$/, '');
    assertSafeRelPath(entry);
    const absEntry = path.join(localDir, ...entry.split('/'));
    let st;
    try {
      st = statSync(absEntry);
    } catch {
      continue;
    }
    if (st.isFile()) {
      if (exts.has(path.posix.extname(entry).toLowerCase()) && st.size <= maxFileBytes) {
        files.add(entry);
      }
    } else if (st.isDirectory()) {
      const nested = walkFiles(absEntry, {
        skipDirs: SKIP_DIRS,
        matchFile: (_rel, name, abs) => {
          if (!exts.has(path.posix.extname(name).toLowerCase())) return false;
          try {
            return statSync(abs).size <= maxFileBytes;
          } catch {
            return false;
          }
        },
      });
      for (const rel of nested) files.add(`${entry}/${rel}`);
    }
  }
  const sorted = [...files].sort();
  let totalBytes = 0;
  for (const rel of sorted) {
    totalBytes += statSync(path.join(localDir, ...rel.split('/'))).size;
  }
  if (totalBytes > maxPackMb * 1024 * 1024) {
    throw new Error(`collectPackFiles: total ${(totalBytes / 1048576).toFixed(2)} MB exceeds maxPackMb ${maxPackMb}`);
  }
  return sorted;
}
