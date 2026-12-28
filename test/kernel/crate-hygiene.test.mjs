import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CRATE_DIR = path.join(AUDIT_DIR, 'crates', 'audit-layout-kernel');

test('ported Rust files carry typora c8b2f04 PolyForm attribution header and crate ignores target/', () => {
  const header = 'Adapted from typora layout-kernel c8b2f04 (PolyForm Noncommercial 1.0.0)';
  const ported = [
    'src/input.rs',
    'src/style.rs',
    'src/v2_template.rs',
    ...readdirSync(path.join(CRATE_DIR, 'src', 'layout'))
      .filter((name) => name.endsWith('.rs'))
      .map((name) => `src/layout/${name}`),
  ];
  assert.ok(ported.length >= 17);
  for (const rel of ported) {
    const content = readFileSync(path.join(CRATE_DIR, rel), 'utf8');
    assert.ok(content.includes(header), `${rel} must include attribution header`);
  }

  const gitignore = readFileSync(path.join(CRATE_DIR, '.gitignore'), 'utf8');
  assert.match(gitignore, /^\/target$/m);
  assert.match(gitignore, /^target\/$/m);

  const cargoToml = readFileSync(path.join(CRATE_DIR, 'Cargo.toml'), 'utf8');
  assert.match(cargoToml, /\[workspace\]/);
  assert.match(cargoToml, /crate-type = \["cdylib", "rlib"\]/);
  assert.match(cargoToml, /opt-level = 3/);
  assert.match(cargoToml, /lto = true/);

  assert.ok(existsSync(path.join(CRATE_DIR, 'dist', 'audit_layout_kernel.wasm')));
  assert.ok(existsSync(path.join(CRATE_DIR, 'Cargo.lock')));
});

test('audit/kernel/session.mjs is browser-safe (LF, no node: imports, no eval/new Function)', () => {
  const files = [
    path.join(AUDIT_DIR, 'kernel', 'session.mjs'),
    path.join(TEST_DIR, 'm522-line-output.test.mjs'),
    path.join(TEST_DIR, 'crate-hygiene.test.mjs'),
    path.join(TEST_DIR, 'v2-abi-exports.test.mjs'),
  ];
  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    assert.ok(!raw.includes('\r'), `${file} must use LF line endings`);
  }
  const binding = readFileSync(files[0], 'utf8');
  assert.ok(!binding.includes('eval('), 'session.mjs must not contain eval(');
  assert.ok(!binding.includes('new Function'), 'session.mjs must not contain new Function');
  assert.ok(!/from\s+['"]node:/.test(binding), 'session.mjs must not import node: modules');
  assert.ok(!/import\s*\(\s*['"]node:/.test(binding), 'session.mjs must not dynamic-import node: modules');
});
