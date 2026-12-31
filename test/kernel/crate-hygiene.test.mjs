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
  // M175 LEAFRLIB: leaf crates are rlib-only and link into the unified core.
  assert.match(cargoToml, /crate-type = \["rlib"\]/);
  assert.match(cargoToml, /opt-level = 3/);
  assert.match(cargoToml, /lto = true/);

  // M131: the standalone layout dist is retired; layout is linked into the
  // unified core artifact instead.
  assert.equal(existsSync(path.join(CRATE_DIR, 'dist', 'audit_layout_kernel.wasm')), false);
  assert.ok(existsSync(path.join(AUDIT_DIR, 'crates', 'audit-core', 'dist-v5', 'audit_core.wasm')));
  assert.ok(existsSync(path.join(CRATE_DIR, 'Cargo.lock')));
});

test('kernel v2 ABI tests are LF-normalized', () => {
  const files = [
    'm209-arena-zero-copy-input.test.mjs',
    'm522-line-output.test.mjs',
    'crate-hygiene.test.mjs',
    'v2-abi-exports.test.mjs',
    'v2-abi-driver.test.mjs',
    'v2-abi-side-tables.test.mjs',
    'v2-abi-rev1.test.mjs',
    'abi-v2-text-options.test.mjs',
    'abi-v3-handoff-consumer.test.mjs',
    'abi-v3-handoff-producer.test.mjs',
    'text-layout-parity-corpus.mjs',
  ];
  for (const name of files) {
    const raw = readFileSync(path.join(TEST_DIR, name), 'utf8');
    assert.ok(!raw.includes('\r'), `${name} must use LF line endings`);
  }
});
