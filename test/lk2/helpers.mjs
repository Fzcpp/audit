import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const LK2_TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_DIR = path.resolve(LK2_TEST_DIR, '..', '..');
const baseline = JSON.parse(readFileSync(path.join(AUDIT_DIR, 'typora-baseline.json'), 'utf8'));

function isFile(target) {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function readCliOption(flagName, argv = process.argv) {
  const prefix = `${flagName}=`;
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === flagName && argv[i + 1]) return argv[i + 1];
  }
  return undefined;
}

export function mainRepoRoot() {
  try {
    const commonDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: path.dirname(AUDIT_DIR), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (commonDir) return path.resolve(path.dirname(commonDir));
  } catch {}
  return path.dirname(AUDIT_DIR);
}

export function hasTyporaMarker(root) {
  if (!root || !isFile(path.join(root, 'package.json'))) return false;
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (pkg.name !== baseline.markerPackageName) return false;
  } catch {
    return false;
  }
  for (const rel of baseline.markerFiles) if (!isFile(path.join(root, rel))) return false;
  return true;
}

export function findTyporaRoot(options = {}) {
  const env = options.env || process.env;
  const cli = options.cliPath !== undefined ? options.cliPath : readCliOption('--typora-root');
  const candidates = [];
  if (cli) candidates.push(path.resolve(cli));
  if (env && env.AUDIT_TYPORA_ROOT) candidates.push(path.resolve(env.AUDIT_TYPORA_ROOT));
  candidates.push(path.resolve(AUDIT_DIR, '..', baseline.defaultLocalPath));
  candidates.push(path.resolve(mainRepoRoot(), 'typora-wt-audit'));
  for (const candidate of candidates) {
    if (hasTyporaMarker(candidate)) return candidate;
  }
  return null;
}

export function requireTypora(t) {
  const root = findTyporaRoot();
  if (!root) {
    t.skip('external read-only typora-wt-audit baseline not present');
    return null;
  }
  const wasmPath = path.join(root, baseline.wasm.path);
  const wasmBytes = readFileSync(wasmPath);
  const wasmSha256 = createHash('sha256').update(wasmBytes).digest('hex');
  return { root, wasmPath, wasmBytes, wasmSha256, baseline };
}

export function externalFileExists(info, relPath) {
  return Boolean(info && info.root) && isFile(path.join(info.root, relPath));
}

export async function importExternalFontSignature(t) {
  const info = requireTypora(t);
  if (!info) return null;
  const relPath = 'src/text/font-signature.js';
  if (!externalFileExists(info, relPath)) {
    t.skip(`external file ${relPath} absent in this AUDIT_TYPORA_ROOT`);
    return null;
  }
  const modulePath = path.join(info.root, relPath);
  return import(pathToFileURL(modulePath).href);
}

export function readExternalSource(info, relPath) {
  return readFileSync(path.join(info.root, relPath), 'utf8');
}

// 按测试粒度检查被读外部文件；缺失时仅跳过当前测试（真实 wasm 往返测试不受影响）。
export function requireExternalSource(t, info, relPath) {
  if (!externalFileExists(info, relPath)) {
    t.skip(`external file ${relPath} absent in this AUDIT_TYPORA_ROOT`);
    return null;
  }
  return readExternalSource(info, relPath);
}
