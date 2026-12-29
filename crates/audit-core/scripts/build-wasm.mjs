#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex, verifyCoreWasm } from './verify-wasm.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CRATE_DIR = path.resolve(HERE, '..');
const REPO_DIR = path.resolve(CRATE_DIR, '..', '..');
const MANIFEST = path.join(CRATE_DIR, 'Cargo.toml');
const DIST_WASM = path.join(CRATE_DIR, 'dist', 'audit_core.wasm');
const DEFAULT_TARGET_DIR = path.join(CRATE_DIR, 'target');
const WASM_REL = path.join('wasm32-unknown-unknown', 'release', 'audit_core.wasm');

function buildCargo(targetDir) {
  const cargo = process.env.CARGO ?? 'cargo';
  const result = spawnSync(
    cargo,
    [
      'build',
      '--release',
      '--offline',
      '--locked',
      '--target',
      'wasm32-unknown-unknown',
      '--manifest-path',
      MANIFEST,
    ],
    {
      cwd: REPO_DIR,
      env: { ...process.env, CARGO_TARGET_DIR: targetDir },
      stdio: 'inherit',
    },
  );
  if (result.error) throw new Error(`failed to run ${cargo}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${cargo} build exited with ${result.status}`);
  const artifact = path.join(targetDir, WASM_REL);
  if (!existsSync(artifact)) throw new Error(`missing build artifact ${artifact}`);
  return artifact;
}

function summarize(bytes) {
  const verified = verifyCoreWasm(bytes);
  return {
    size: verified.size,
    sha256: verified.sha256,
    imports: verified.imports,
    memories: verified.memories,
    globals: verified.globals,
    functions: verified.functions,
    exportCount: verified.exportCount,
    abiVersion: verified.abiVersion,
    capabilities: verified.capabilities,
  };
}

function install(artifact) {
  mkdirSync(path.dirname(DIST_WASM), { recursive: true });
  copyFileSync(artifact, DIST_WASM);
  return summarize(readFileSync(DIST_WASM));
}

function buildOnce() {
  const targetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : DEFAULT_TARGET_DIR;
  return install(buildCargo(targetDir));
}

function buildDeterministic() {
  const targetA = path.join(DEFAULT_TARGET_DIR, 'determinism-a');
  const targetB = path.join(DEFAULT_TARGET_DIR, 'determinism-b');
  for (const dir of [targetA, targetB]) rmSync(dir, { recursive: true, force: true });
  const artifactA = buildCargo(targetA);
  const artifactB = buildCargo(targetB);
  const bytesA = readFileSync(artifactA);
  const bytesB = readFileSync(artifactB);
  if (!bytesA.equals(bytesB)) {
    throw new Error(
      `rebuild mismatch: ${sha256Hex(bytesA)} (${bytesA.length} B) != ${sha256Hex(bytesB)} (${bytesB.length} B)`,
    );
  }
  const summary = install(artifactA);
  if (!readFileSync(DIST_WASM).equals(bytesA)) {
    throw new Error('installed dist/audit_core.wasm differs from rebuilt bytes');
  }
  return {
    ...summary,
    deterministic: true,
    build_a_sha256: sha256Hex(bytesA),
    build_b_sha256: sha256Hex(bytesB),
  };
}

function verifyOnly() {
  const bytes = readFileSync(DIST_WASM);
  return summarize(bytes);
}

try {
  const args = new Set(process.argv.slice(2));
  const allowed = new Set(['--deterministic', '--verify-only']);
  const unknown = [...args].filter((arg) => !allowed.has(arg));
  if (unknown.length > 0) throw new Error(`unknown arguments: ${unknown.join(' ')}`);
  if (args.has('--deterministic') && args.has('--verify-only')) {
    throw new Error('--deterministic and --verify-only are mutually exclusive');
  }
  let result;
  if (args.has('--verify-only')) {
    result = { mode: 'verify-only', path: DIST_WASM, ...verifyOnly() };
  } else if (args.has('--deterministic')) {
    result = { mode: 'deterministic', path: DIST_WASM, ...buildDeterministic() };
  } else {
    result = { mode: 'build', path: DIST_WASM, ...buildOnce() };
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`[audit-core build] FAIL: ${error.message}`);
  process.exitCode = 1;
}
