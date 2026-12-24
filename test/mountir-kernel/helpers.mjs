import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
export const OWN_KERNEL_WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm');
export const FONT_SHAPER_WASM_PATH = path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm');

export function readOwnKernelWasm() {
  return fs.readFileSync(OWN_KERNEL_WASM_PATH);
}

export function readFontShaperWasm() {
  return fs.readFileSync(FONT_SHAPER_WASM_PATH);
}

function isNonEmptyFile(p) {
  try { return fs.existsSync(p) && fs.statSync(p).isFile() && fs.statSync(p).size > 0; } catch { return false; }
}

export function findSystemFontPath(env = process.env) {
  const candidates = [];
  for (const key of ['AUDIT_TEST_FONT', 'FONT_PATH']) {
    if (env[key]) candidates.push(env[key]);
  }
  const windir = env.WINDIR || env.SystemRoot;
  if (windir) {
    for (const name of ['arial.ttf', 'msyh.ttc', 'segoeui.ttf', 'calibri.ttf']) {
      candidates.push(path.join(windir, 'Fonts', name));
    }
  }
  candidates.push(
    path.join('/', 'usr', 'share', 'fonts', 'truetype', 'dejavu', 'DejaVuSans.ttf'),
    path.join('/', 'usr', 'share', 'fonts', 'truetype', 'liberation', 'LiberationSans-Regular.ttf'),
    path.join('/', 'System', 'Library', 'Fonts', 'Supplemental', 'Arial.ttf'),
  );
  for (const p of candidates) {
    if (isNonEmptyFile(p)) return p;
  }
  return null;
}

export function findBaselineWasmPath(options = {}) {
  const env = options.env || process.env;
  const auditDir = path.resolve(options.auditDir || AUDIT_DIR);
  let wasmRel = path.join('layout-kernel', 'dist', 'layout_kernel.wasm');
  let defaultRel = path.join('..', 'typora-wt-audit');
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(auditDir, 'typora-baseline.json'), 'utf8'));
    if (manifest.wasm?.path) wasmRel = path.join(...String(manifest.wasm.path).split('/'));
    if (manifest.defaultLocalPath) defaultRel = manifest.defaultLocalPath;
  } catch {
  }

  const roots = [];
  const pushRoot = (r) => {
    if (r && !roots.includes(r)) roots.push(path.resolve(r));
  };
  if (options.typoraRoot) pushRoot(options.typoraRoot);
  if (env.AUDIT_TYPORA_ROOT) pushRoot(env.AUDIT_TYPORA_ROOT);
  pushRoot(path.resolve(auditDir, defaultRel));

  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(auditDir),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 5000,
    }).trim();
    if (commonDir) pushRoot(path.join(path.dirname(commonDir), 'typora-wt-audit'));
  } catch {
  }

  for (const r of roots) {
    const p = path.join(r, wasmRel);
    if (isNonEmptyFile(p)) return p;
  }
  return null;
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
