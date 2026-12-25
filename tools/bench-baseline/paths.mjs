import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_DIR = path.resolve(HERE, '..', '..');

export function loadBaselineManifest(auditDir = AUDIT_DIR) {
  return JSON.parse(fs.readFileSync(path.join(auditDir, 'typora-baseline.json'), 'utf8'));
}

export function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

export function getMainCheckoutRoot(auditDir = AUDIT_DIR) {
  const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: path.dirname(path.resolve(auditDir)),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  return path.dirname(path.resolve(commonDir));
}

function hasAllFiles(dir, relFiles) {
  return relFiles.every((rel) => fs.existsSync(path.join(dir, rel)));
}

function isValidTyporaDir(dir, manifest) {
  if (!dir || !fs.existsSync(dir)) return false;
  if (!hasAllFiles(dir, manifest.markerFiles)) return false;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return pkg.name === manifest.markerPackageName;
  } catch {
    return false;
  }
}

export function resolveTyporaRoot({ cliArg = '', auditDir = AUDIT_DIR, env = process.env, manifest = loadBaselineManifest(auditDir) } = {}) {
  const attempts = [];
  const tryCandidate = (label, candidate, explicit) => {
    if (!candidate) return null;
    const abs = path.resolve(candidate);
    if (isValidTyporaDir(abs, manifest)) return abs;
    attempts.push({ source: label, path: abs });
    if (explicit) throw new Error(`显式 typora root 无效 (${label}): ${abs}`);
    return null;
  };
  return tryCandidate('cli', cliArg, true)
    || tryCandidate('env:AUDIT_TYPORA_ROOT', env.AUDIT_TYPORA_ROOT, false)
    || tryCandidate('relative-default', path.resolve(auditDir, manifest.defaultLocalPath), false)
    || (() => {
      try {
        const mainRoot = getMainCheckoutRoot(auditDir);
        return tryCandidate('git-common-dir-sibling', path.join(mainRoot, 'typora-wt-audit'), false);
      } catch (e) {
        attempts.push({ source: 'git-common-dir-sibling', error: String(e.message || e) });
        return null;
      }
    })()
    || (() => { throw new Error(`无法解析锁定 typora 根目录，尝试记录: ${JSON.stringify(attempts)}`); })();
}

export function resolveGamesRoot({ cliArg = '', auditDir = AUDIT_DIR, env = process.env, manifest = loadBaselineManifest(auditDir) } = {}) {
  const relMarkers = manifest.games.markerFiles;
  const tryCandidate = (candidate, explicit = false) => {
    if (!candidate) return null;
    const abs = path.resolve(candidate);
    if (hasAllFiles(abs, relMarkers)) return abs;
    if (explicit) throw new Error(`显式 games root 无效 (cli): ${abs}`);
    return null;
  };
  return tryCandidate(cliArg, true)
    || tryCandidate(env.AUDIT_GAMES_ROOT)
    || tryCandidate(path.resolve(auditDir, manifest.games.defaultLocalPath))
    || tryCandidate(path.join(getMainCheckoutRoot(auditDir), 'games'))
    || (() => { throw new Error('无法解析 games 根目录（缺少标记文件 lowpoly.json）'); })();
}

export function checkTyporaBaselineIntegrity(typoraRoot, manifest = loadBaselineManifest()) {
  const head = execFileSync('git', ['-C', typoraRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const porcelain = execFileSync('git', ['-C', typoraRoot, 'status', '--porcelain'], { encoding: 'utf8' });
  const wasmPath = path.join(typoraRoot, manifest.wasm.path);
  const wasmBuf = fs.readFileSync(wasmPath);
  const wasmSha = sha256Buffer(wasmBuf);
  return {
    typoraRoot: path.resolve(typoraRoot),
    head,
    expectedCommit: manifest.commit,
    commitMatch: head === manifest.commit,
    gitStatusClean: porcelain.trim() === '',
    gitStatusPorcelain: porcelain,
    wasmPath,
    wasmBytes: wasmBuf.length,
    expectedWasmBytes: manifest.wasm.bytes,
    wasmBytesMatch: wasmBuf.length === manifest.wasm.bytes,
    wasmSha256: wasmSha,
    expectedWasmSha256: manifest.wasm.sha256,
    wasmSha256Match: wasmSha === manifest.wasm.sha256,
    ok: head === manifest.commit && porcelain.trim() === '' && wasmSha === manifest.wasm.sha256,
  };
}
