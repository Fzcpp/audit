// Own-rust wasm/font asset resolution for the M1 visual-evidence capture tool.
// Pure Node (fs/path/crypto only); extracted from the retired mountir runner.

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(__dirname, '..', '..');
const PROTO_URL_PATH = '/prototypes/mountir/index.html';

// Standalone layout kernel wasm remains a separate session instance for mountIR;
// font shaper exports are served from the unified ABI v5 core artifact.
export const OWN_KERNEL_WASM_REL = 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm';
export const FONT_SHAPER_WASM_REL = 'crates/audit-core/dist-v5/audit_core.wasm';
export const MOUNTIR_FONT_ROUTE = '/__mountir-font';

export function buildPrototypePath(options = {}) {
  if (options.kernelMode !== 'own-rust') return PROTO_URL_PATH;
  const q = new URLSearchParams();
  q.set('kernelMode', 'own-rust');
  q.set('kernelWasm', options.kernelWasmUrl || `/${OWN_KERNEL_WASM_REL}`);
  q.set('fontShaperWasm', options.fontShaperWasmUrl || `/${FONT_SHAPER_WASM_REL}`);
  if (options.fontUrl) q.set('font', options.fontUrl);
  return `${PROTO_URL_PATH}?${q.toString()}`;
}

export function resolveMountirFont(fontPathOption) {
  if (fontPathOption) {
    if (fs.existsSync(fontPathOption) && fs.statSync(fontPathOption).isFile()) return fontPathOption;
    throw new Error(`explicit font path not found (refusing silent fallback): ${fontPathOption}`);
  }
  const candidates = [
    process.env.AUDIT_TEST_FONT || '',
    'C:/Windows/Fonts/arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    'C:/Windows/Fonts/msyh.ttc',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function toPosixRel(root, absPath) {
  return path.relative(root, absPath).split(path.sep).join('/');
}

export function resolveOwnRustAssets(args, auditRoot = AUDIT_DIR) {
  if (args.kernelMode !== 'own-rust') {
    return { protoPath: PROTO_URL_PATH, fontAbsPath: null, ownRust: null };
  }
  const kernelWasmAbs = args.kernelWasmPath || path.join(auditRoot, OWN_KERNEL_WASM_REL);
  const fontShaperWasmAbs = args.fontShaperWasmPath || path.join(auditRoot, FONT_SHAPER_WASM_REL);
  for (const [label, abs] of [['kernel wasm', kernelWasmAbs], ['font-shaper wasm', fontShaperWasmAbs]]) {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`${label} not found: ${abs}`);
    const rel = toPosixRel(auditRoot, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`${label} must live under audit/ so the static server can serve it: ${abs}`);
    }
  }
  const kernelBytes = fs.readFileSync(kernelWasmAbs);
  const shaperBytes = fs.readFileSync(fontShaperWasmAbs);
  const kernelRel = toPosixRel(auditRoot, kernelWasmAbs);
  const shaperRel = toPosixRel(auditRoot, fontShaperWasmAbs);
  const fontAbsPath = resolveMountirFont(args.fontPath);
  let font = null;
  let fontUrl = null;
  if (fontAbsPath) {
    const fontBytes = fs.readFileSync(fontAbsPath);
    font = {
      path: fontAbsPath,
      bytes: fontBytes.byteLength,
      sha256: sha256Hex(fontBytes),
      source: 'os-system-font (read-only, not committed)',
    };
    fontUrl = MOUNTIR_FONT_ROUTE;
  }
  const protoPath = buildPrototypePath({
    kernelMode: 'own-rust',
    kernelWasmUrl: `/${kernelRel}`,
    fontShaperWasmUrl: `/${shaperRel}`,
    fontUrl,
  });
  return {
    protoPath,
    fontAbsPath,
    ownRust: {
      kernelMode: 'own-rust',
      kernelWasm: { path: kernelRel, bytes: kernelBytes.byteLength, sha256: sha256Hex(kernelBytes) },
      fontShaperWasm: { path: shaperRel, bytes: shaperBytes.byteLength, sha256: sha256Hex(shaperBytes) },
      font,
      textProviderPlan: font ? 'air-font FontShaper (font bytes served from OS system font via same-origin route)' : 'synthetic-advance-table (no system font found; FontShaper not exercised)',
    },
  };
}
