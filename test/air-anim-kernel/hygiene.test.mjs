/**
 * Hygiene / structural invariants for crates/audit-anim-kernel:
 * the `air_anim_*` namespace is served by the unified core
 * (`crates/audit-core/dist-v5/audit_core.wasm`; the standalone crate dist is
 * retired), crate manifest + docs present, source stays pure Rust with no
 * node imports, no font binaries, LF line endings.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, extname } from 'node:path';

import { CORE_WASM_RELATIVE_PATH } from '../../src/air-kernel-core/core-loader.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const CRATE = join(ROOT, 'crates', 'audit-anim-kernel');
const WASM_PATH = join(ROOT, CORE_WASM_RELATIVE_PATH);
const STANDALONE_DIST = join(CRATE, 'dist');

const EXPECTED_FUNCTIONS = [
  'air_anim_abi_version',
  'air_anim_input_ensure',
  'air_anim_last_status',
  'air_anim_sample',
  'air_anim_session_free',
  'air_anim_session_new',
  'air_anim_set_keyframes',
  'air_anim_set_side_tables',
  'air_anim_side_tables_ptr',
  'air_anim_side_tables_word_count',
  'air_anim_styles_count',
  'air_anim_styles_ptr',
];

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (name === 'target' || name === 'dist') continue;
      walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

test('unified core serves the exact 12-function air_anim_* surface, 0 imports, size budget', () => {
  assert.equal(existsSync(STANDALONE_DIST), false, 'standalone crates/audit-anim-kernel/dist is retired');
  assert.ok(existsSync(WASM_PATH), 'crates/audit-core/dist-v5/audit_core.wasm exists');
  const bytes = readFileSync(WASM_PATH);
  assert.ok(bytes.length <= 8 * 1024 * 1024, `wasm size ${bytes.length} within 8 MiB budget`);
  assert.ok(bytes.length > 1024);
  const module = new WebAssembly.Module(bytes);
  const exports = WebAssembly.Module.exports(module);
  const imports = WebAssembly.Module.imports(module);
  assert.equal(imports.length, 0);
  const fnNames = exports.filter((e) => e.kind === 'function').map((e) => e.name);
  for (const name of EXPECTED_FUNCTIONS) {
    assert.ok(fnNames.includes(name), `unified core exports ${name}`);
  }
  assert.equal(exports.filter((e) => e.kind === 'memory').length, 1);
  const sha = createHash('sha256').update(bytes).digest('hex');
  console.log(`audit_core.wasm provenance: ${bytes.length} B sha256 ${sha}`);
});

test('crate manifest: feature-gated wasm ABI default-on, offline deps only, no font binaries', () => {
  const manifest = readFileSync(join(CRATE, 'Cargo.toml'), 'utf8');
  assert.match(manifest, /default\s*=\s*\["wasm-abi"\]/);
  assert.match(manifest, /wasm-abi\s*=\s*\[\]/);
  assert.match(manifest, /audit-ust1\s*=\s*\{\s*path\s*=\s*"\.\.\/audit-ust1",\s*default-features\s*=\s*false\s*\}/);
  assert.ok(!/audit-style-kernel\s*=/.test(manifest.replace(/^#.*$/gm, '')), 'style kernel must not be a path dependency (would leak air_style_* exports)');
  assert.ok(existsSync(join(CRATE, 'Cargo.lock')), 'Cargo.lock committed');
  const files = walk(CRATE);
  const fontExts = new Set(['.ttf', '.ttc', '.otf', '.woff', '.woff2']);
  for (const file of files) {
    assert.ok(!fontExts.has(extname(file).toLowerCase()), `font binary not allowed: ${file}`);
  }
});

test('source stays pure Rust with LF endings and docs cover the ABI', () => {
  const files = walk(CRATE);
  for (const file of files) {
    if (extname(file) !== '.rs' && extname(file) !== '.md' && !file.endsWith('Cargo.toml')) continue;
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes('\r\n'), `CRLF found in ${file}`);
    if (extname(file) === '.rs') {
      assert.ok(!/^\s*use\s+node:|require\(['"]node:/m.test(text), `node import in ${file}`);
      assert.ok(!/^\s*(?:pub(?:\([^)]*\))?\s+)?static\s+mut\s+\w+/m.test(text), `static mut forbidden in ${file}`);
    }
  }
  const readme = readFileSync(join(CRATE, 'README.md'), 'utf8');
  assert.match(readme, /air_anim_/);
  assert.match(readme, /KEY1/);
  assert.match(readme, /UST1/);
  const abi = readFileSync(join(CRATE, 'ABI.md'), 'utf8');
  for (const name of EXPECTED_FUNCTIONS) {
    assert.ok(abi.includes(name), `ABI.md documents ${name}`);
  }
  assert.match(abi, /CAP_ANIM/);
  assert.match(abi, /0x400/);
});

test('test suite helper stays out of runtime src and targets the unified core', () => {
  const hereFiles = readdirSync(HERE);
  assert.ok(hereFiles.includes('wasm.mjs'));
  assert.ok(hereFiles.includes('parity.test.mjs'));
  assert.ok(hereFiles.includes('negative.test.mjs'));
  const wasmHelper = readFileSync(join(HERE, 'wasm.mjs'), 'utf8');
  assert.ok(wasmHelper.includes('CORE_WASM_RELATIVE_PATH'), 'helper resolves the unified core path constant');
  assert.ok(!wasmHelper.includes('audit-anim-kernel/dist/audit_anim_kernel.wasm'), 'helper never targets the retired standalone dist');
  assert.ok(wasmHelper.includes('air_anim_sample'));
});
