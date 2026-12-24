import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { resolveGamesRoot, resolveTyporaRoot } from '../../m0/paths.mjs';

export const M0B_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const AUDIT_DIR = path.resolve(M0B_DIR, '..', '..');
export const REPORTS_DIR = path.join(AUDIT_DIR, 'reports', 'm0b');
export const M0A_RESULTS_PATH = path.join(AUDIT_DIR, 'reports', 'm0a', 'm0a-results.json');

export const PROBE_GAMES = Object.freeze(['clash-royale', 'boxhead']);

export function getMainRootFromGit(cwd = AUDIT_DIR) {
  const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  if (!commonDir) throw new Error('git rev-parse --git-common-dir returned an empty path');
  return path.dirname(commonDir);
}

export function resolveEnvironment(options = {}) {
  const cwd = options.cwd || process.cwd();
  const gamesRoot = resolveGamesRoot(options.gamesRootArg, {
    cwd,
    auditDir: options.auditDir || AUDIT_DIR,
  });
  const typoraRoot = resolveTyporaRoot(options.typoraRootArg, {
    cwd,
    auditDir: options.auditDir || AUDIT_DIR,
  });
  const mainRoot = getMainRootFromGit(cwd);
  return {
    auditDir: options.auditDir || AUDIT_DIR,
    gamesRoot,
    typoraRoot,
    mainRoot,
  };
}

export function resolveGameEntry(gameDir) {
  for (const rel of ['game.html', 'index.html']) {
    const abs = path.join(gameDir, rel);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) return rel;
  }
  throw new Error(`No game.html or index.html entry found in ${gameDir}`);
}

export function gameSiteInfo(gamesRoot, gameId) {
  const gameDir = path.join(gamesRoot, gameId);
  const siteDir = path.join(gameDir, 'site');
  if (!fs.existsSync(siteDir) || !fs.statSync(siteDir).isDirectory()) {
    throw new Error(`Missing built site directory: ${siteDir}`);
  }
  const entry = resolveGameEntry(siteDir);
  return { gameId, gameDir, siteDir, entry };
}

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}
