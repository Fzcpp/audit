// M175 LEAFRLIB: ADR-033 build-chain hygiene — only crates/audit-core produces
// the unified wasm artifact (crates/audit-core/dist-v5). Every other crate
// under crates/* is an rlib leaf linked into audit-core via path dependencies;
// none of them may reintroduce a standalone cdylib wasm build.
//
// Pure Node (node:fs + node:test + node:assert), zero external deps, LF.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CRATES_DIR = path.join(AUDIT_DIR, 'crates');
const UNIFIED_CORE_CRATE = 'audit-core';
// The nine leaf crates switched to rlib-only by M175 (plus audit-arena, which
// was already rlib-only).
const EXPECTED_LEAF_CRATES = Object.freeze([
  'audit-anim-kernel',
  'audit-arena',
  'audit-font-metrics',
  'audit-font-shaper',
  'audit-hit-kernel',
  'audit-layout-kernel',
  'audit-render-plan-kernel',
  'audit-style-kernel',
  'audit-svg-kernel',
  'audit-ust1',
]);

function readManifest(crateName) {
  const file = path.join(CRATES_DIR, crateName, 'Cargo.toml');
  assert.ok(fs.existsSync(file), `missing manifest: crates/${crateName}/Cargo.toml`);
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('\r'), `crates/${crateName}/Cargo.toml must use LF line endings`);
  return raw;
}

// Strip TOML comments so prose mentioning cdylib (e.g. "leaf crates never
// build a standalone cdylib") never counts as a declared crate-type.
function stripComments(tomlText) {
  return tomlText
    .split('\n')
    .map((line) => {
      let inString = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === '"' && line[i - 1] !== '\\') inString = !inString;
        else if (ch === '#' && !inString) return line.slice(0, i);
      }
      return line;
    })
    .join('\n');
}

// Collect every `crate-type = [...]` declaration in the manifest, returning
// the flattened list of quoted crate type names across all declarations.
function declaredCrateTypes(tomlText) {
  const stripped = stripComments(tomlText);
  const types = [];
  const declRe = /^\s*crate-type\s*=\s*\[([^\]]*)\]\s*$/gm;
  let decl;
  while ((decl = declRe.exec(stripped)) !== null) {
    const listBody = decl[1];
    const itemRe = /"([^"]+)"/g;
    let item;
    while ((item = itemRe.exec(listBody)) !== null) {
      types.push(item[1]);
    }
  }
  return types;
}

function discoverCrates() {
  return fs
    .readdirSync(CRATES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => fs.existsSync(path.join(CRATES_DIR, name, 'Cargo.toml')))
    .sort();
}

test('M175 unified core crate audit-core stays the single cdylib producer', () => {
  const types = declaredCrateTypes(readManifest(UNIFIED_CORE_CRATE));
  assert.ok(
    types.includes('cdylib'),
    `crates/${UNIFIED_CORE_CRATE}/Cargo.toml must keep "cdylib" (unified core wasm producer); declared crate-type: [${types.join(', ')}]`,
  );
  assert.ok(
    types.includes('rlib'),
    `crates/${UNIFIED_CORE_CRATE}/Cargo.toml must keep "rlib"; declared crate-type: [${types.join(', ')}]`,
  );
});

test('M175 every leaf crate under crates/* is rlib-only (no cdylib)', () => {
  const discovered = discoverCrates();
  const leaves = discovered.filter((name) => name !== UNIFIED_CORE_CRATE);
  assert.ok(leaves.length > 0, 'expected leaf crates under crates/*');

  for (const expected of EXPECTED_LEAF_CRATES) {
    assert.ok(
      leaves.includes(expected),
      `expected leaf crate crates/${expected} to exist with a Cargo.toml (found: ${leaves.join(', ')})`,
    );
  }

  const withCdylib = [];
  const missingRlib = [];
  const notRlibOnly = [];
  for (const crateName of leaves) {
    const types = declaredCrateTypes(readManifest(crateName));
    if (types.includes('cdylib')) withCdylib.push(crateName);
    if (!types.includes('rlib')) missingRlib.push(crateName);
    const unique = [...new Set(types)].sort();
    if (unique.length !== 1 || unique[0] !== 'rlib') notRlibOnly.push(`${crateName}: [${types.join(', ')}]`);
  }

  assert.deepEqual(
    withCdylib,
    [],
    `leaf crates must not declare "cdylib" (only crates/${UNIFIED_CORE_CRATE} builds wasm): ${withCdylib.join(', ')}`,
  );
  assert.deepEqual(
    missingRlib,
    [],
    `leaf crates must declare "rlib" so audit-core can link them: ${missingRlib.join(', ')}`,
  );
  assert.deepEqual(
    notRlibOnly,
    [],
    `leaf crates must be rlib-only (crate-type = ["rlib"]): ${notRlibOnly.join('; ')}`,
  );
});

test('M175 leaf manifests declare exactly one crate-type declaration each', () => {
  const leaves = discoverCrates().filter((name) => name !== UNIFIED_CORE_CRATE);
  const offenders = [];
  for (const crateName of leaves) {
    const stripped = stripComments(readManifest(crateName));
    const decls = stripped.match(/^\s*crate-type\s*=/gm) ?? [];
    if (decls.length !== 1) offenders.push(`${crateName} (${decls.length} declarations)`);
  }
  assert.deepEqual(
    offenders,
    [],
    `each leaf Cargo.toml must declare crate-type exactly once: ${offenders.join(', ')}`,
  );
});
