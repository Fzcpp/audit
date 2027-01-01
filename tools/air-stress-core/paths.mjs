/**
 * Path guards for stress runner outputs. Pure functions, no I/O required to
 * validate shape; optional io for canonicalizing symlinks.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class UsageConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageConfigError';
    this.exitCode = 2;
  }
}

export function assertOutDirAllowed(outDir, options = {}) {
  const raw = typeof outDir === 'string' ? outDir : '';
  if (!raw.trim()) throw new UsageConfigError('必须显式指定 --out <目录>（绝不默认写 reports/）');
  if (raw.includes('\0')) throw new UsageConfigError('--out 含非法 NUL 字符');
  const segmentsRaw = raw.replace(/\\/g, '/').split('/');
  if (segmentsRaw.some((seg) => seg === '..')) {
    throw new UsageConfigError('--out 拒绝 .. 路径穿越');
  }
  if (segmentsRaw.some((seg) => seg.toLowerCase() === 'reports')) {
    throw new UsageConfigError('--out 拒绝写入 reports/ 目录（大小写不敏感）');
  }
  const io = options.io || fs;
  const resolved = path.resolve(options.cwd || process.cwd(), raw);
  const canonical = canonicalizeWithAncestors(resolved, io);
  const canonSegs = canonical.replace(/\\/g, '/').split('/');
  if (canonSegs.some((seg) => seg.toLowerCase() === 'reports')) {
    throw new UsageConfigError('--out 解析后的真实路径位于 reports/ 下，已拒绝');
  }
  const tmpRoot = canonicalizeWithAncestors(path.resolve(options.tmpDir || os.tmpdir()), io);
  if (isInsideOrEqual(canonical, tmpRoot)) {
    return { outDir: resolved, canonical, allowedRoot: 'tmpdir' };
  }
  const repoRoots = Array.isArray(options.repoRoots) && options.repoRoots.length
    ? options.repoRoots.map((r) => path.resolve(r))
    : [path.resolve(options.repoRoot || findWorktreeRoot())];
  for (const repoRoot of repoRoots) {
    const outRoot = canonicalizeWithAncestors(path.join(repoRoot, 'out'), io);
    if (isInsideOrEqual(canonical, outRoot)) {
      return { outDir: resolved, canonical, allowedRoot: 'repo-out' };
    }
  }
  // Explicit non-repo, non-tmp absolute directory outside any repo: allowed only if
  // not under a checkout's root files and outside reports. Keep conservative:
  // permit explicit out paths outside worktree only when clearly outside repoRoots.
  const insideRepo = repoRoots.some((rr) => isInsideOrEqual(canonical, canonicalizeWithAncestors(rr, io)));
  if (insideRepo) {
    throw new UsageConfigError('--out 在仓库内必须位于 out/ 子目录下');
  }
  return { outDir: resolved, canonical, allowedRoot: 'external-explicit' };
}

function canonicalizeWithAncestors(targetPath, io) {
  let cur = path.resolve(targetPath);
  const tail = [];
  for (let i = 0; i < 64; i += 1) {
    try {
      if (io.existsSync(cur)) {
        const real = io.realpathSync(cur);
        return tail.length ? path.resolve(real, ...tail.reverse()) : path.resolve(real);
      }
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.push(path.basename(cur));
    cur = parent;
  }
  return path.resolve(targetPath);
}

function compareKey(p) {
  return String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isInsideOrEqual(child, root) {
  const c = compareKey(child);
  const r = compareKey(root);
  if (!r) return false;
  return c === r || c.startsWith(r + '/');
}

import { fileURLToPath } from 'node:url';

export function findWorktreeRoot(startDir = path.dirname(fileURLToPath(import.meta.url))) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 32; i += 1) {
    try {
      if (fs.existsSync(path.join(cur, 'package.json')) && fs.existsSync(path.join(cur, 'AGENTS.md'))) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(startDir);
}

export const WORKTREE_ROOT = findWorktreeRoot();
