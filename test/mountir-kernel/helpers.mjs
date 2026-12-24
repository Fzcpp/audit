import fs from 'node:fs';
import path from 'node:path';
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

export function findSystemFontPath() {
  const candidates = [
    'C:/Windows/Fonts/arial.ttf',
    'C:/Windows/Fonts/msyh.ttc',
    'C:/Windows/Fonts/segoeui.ttf',
    'C:/Windows/Fonts/calibri.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    '/System/Library/Fonts/Supplemental/Arial.ttf',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
  }
  return null;
}

export function findBaselineWasmPath() {
  const roots = [];
  if (process.env.AUDIT_TYPORA_ROOT) roots.push(process.env.AUDIT_TYPORA_ROOT);
  roots.push('D:/Projects2027/lowpoly-game/typora-wt-audit');
  roots.push(path.resolve(AUDIT_DIR, '..', '..', 'typora-wt-audit'));
  for (const r of roots) {
    const p = path.join(r, 'layout-kernel', 'dist', 'layout_kernel.wasm');
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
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
