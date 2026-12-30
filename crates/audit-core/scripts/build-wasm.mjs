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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sha256Hex, verifyCoreWasm } from './verify-wasm.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CRATE_DIR = path.resolve(HERE, '..');
const REPO_DIR = path.resolve(CRATE_DIR, '..', '..');
const MANIFEST = path.join(CRATE_DIR, 'Cargo.toml');
const DEFAULT_TARGET_DIR = path.join(CRATE_DIR, 'target');
const WASM_REL = path.join('wasm32-unknown-unknown', 'release', 'audit_core.wasm');
const ABI_V2_CARGO_FEATURE = 'abi-v2';
const ABI_V3_CARGO_FEATURE = 'abi-v3';
const ABI_V4_CARGO_FEATURE = 'abi-v4';
const ABI_V5_CARGO_FEATURE = 'abi-v5';

export const DEFAULT_OUT_DIRS = Object.freeze({
  1: path.join(CRATE_DIR, 'dist'),
  2: path.join(CRATE_DIR, 'dist-v2'),
  3: path.join(CRATE_DIR, 'dist-v3'),
  4: path.join(CRATE_DIR, 'dist-v4'),
  5: path.join(CRATE_DIR, 'dist-v5'),
});

export function parseBuildArgs(argv) {
  const args = {
    abi: 1,
    outDir: null,
    deterministic: false,
    verifyOnly: false,
    help: false,
  };
  let abiExplicit = false;
  let outDirExplicit = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { args.help = true; continue; }
    if (arg === '--deterministic') {
      if (args.deterministic) throw new Error('--deterministic 重复指定');
      args.deterministic = true;
      continue;
    }
    if (arg === '--verify-only') {
      if (args.verifyOnly) throw new Error('--verify-only 重复指定');
      args.verifyOnly = true;
      continue;
    }
    if (arg === '--abi' || arg.startsWith('--abi=')) {
      if (abiExplicit) throw new Error('--abi 重复指定');
      abiExplicit = true;
      const value = arg === '--abi' ? argv[++i] : arg.slice('--abi='.length);
      if (value !== '1' && value !== '2' && value !== '3' && value !== '4' && value !== '5') {
        throw new Error(`--abi 必须是 1、2、3、4 或 5，收到：${String(value)}`);
      }
      args.abi = Number(value);
      continue;
    }
    if (arg === '--out-dir' || arg.startsWith('--out-dir=')) {
      if (outDirExplicit) throw new Error('--out-dir 重复指定');
      outDirExplicit = true;
      const value = arg === '--out-dir' ? argv[++i] : arg.slice('--out-dir='.length);
      if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
        throw new Error('--out-dir 缺少有效取值');
      }
      args.outDir = path.resolve(value);
      continue;
    }
    throw new Error(`未知或不支持的参数：${arg}`);
  }
  if (args.deterministic && args.verifyOnly) {
    throw new Error('--deterministic and --verify-only are mutually exclusive');
  }
  if (args.outDir === null) args.outDir = DEFAULT_OUT_DIRS[args.abi];
  return args;
}

export function buildCargoArgs({ abi = 1, manifestPath = MANIFEST } = {}) {
  if (abi !== 1 && abi !== 2 && abi !== 3 && abi !== 4 && abi !== 5) {
    throw new Error(`unsupported core ABI profile ${String(abi)}`);
  }
  const args = [
    'build',
    '--release',
    '--offline',
    '--locked',
    '--target',
    'wasm32-unknown-unknown',
    '--manifest-path',
    manifestPath,
  ];
  if (abi === 2) args.push('--features', ABI_V2_CARGO_FEATURE);
  else if (abi === 3) args.push('--features', ABI_V3_CARGO_FEATURE);
  else if (abi === 4) args.push('--features', ABI_V4_CARGO_FEATURE);
  else if (abi === 5) args.push('--features', ABI_V5_CARGO_FEATURE);
  return args;
}

function buildCargo(targetDir, abi) {
  const cargo = process.env.CARGO ?? 'cargo';
  const result = spawnSync(
    cargo,
    buildCargoArgs({ abi }),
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

function summarize(bytes, abi) {
  const verified = verifyCoreWasm(bytes, { abi });
  return {
    abi: verified.abi,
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

function distPath(outDir) {
  return path.join(outDir, 'audit_core.wasm');
}

function install(artifact, outDir, abi) {
  const target = distPath(outDir);
  mkdirSync(outDir, { recursive: true });
  copyFileSync(artifact, target);
  return summarize(readFileSync(target), abi);
}

function buildOnce(outDir, abi) {
  const targetDir = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : DEFAULT_TARGET_DIR;
  return install(buildCargo(targetDir, abi), outDir, abi);
}

function buildDeterministic(outDir, abi) {
  const targetA = path.join(DEFAULT_TARGET_DIR, 'determinism-a');
  const targetB = path.join(DEFAULT_TARGET_DIR, 'determinism-b');
  for (const dir of [targetA, targetB]) rmSync(dir, { recursive: true, force: true });
  const artifactA = buildCargo(targetA, abi);
  const artifactB = buildCargo(targetB, abi);
  const bytesA = readFileSync(artifactA);
  const bytesB = readFileSync(artifactB);
  if (!bytesA.equals(bytesB)) {
    throw new Error(
      `rebuild mismatch: ${sha256Hex(bytesA)} (${bytesA.length} B) != ${sha256Hex(bytesB)} (${bytesB.length} B)`,
    );
  }
  const summary = install(artifactA, outDir, abi);
  if (!readFileSync(distPath(outDir)).equals(bytesA)) {
    throw new Error('installed dist wasm differs from rebuilt bytes');
  }
  return {
    ...summary,
    deterministic: true,
    build_a_sha256: sha256Hex(bytesA),
    build_b_sha256: sha256Hex(bytesB),
  };
}

function verifyOnly(outDir, abi) {
  const target = distPath(outDir);
  const bytes = readFileSync(target);
  return summarize(bytes, abi);
}

export function main(argv = process.argv.slice(2)) {
  const args = parseBuildArgs(argv);
  if (args.help) {
    console.log('Usage: node crates/audit-core/scripts/build-wasm.mjs [--abi 1|2|3|4|5] [--out-dir <dir>] [--deterministic | --verify-only]');
    return { mode: 'help' };
  }
  const target = distPath(args.outDir);
  if (args.verifyOnly) {
    return { mode: 'verify-only', path: target, ...verifyOnly(args.outDir, args.abi) };
  }
  if (args.deterministic) {
    return { mode: 'deterministic', path: target, ...buildDeterministic(args.outDir, args.abi) };
  }
  return { mode: 'build', path: target, ...buildOnce(args.outDir, args.abi) };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = main();
    if (result.mode !== 'help') console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`[audit-core build] FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}
