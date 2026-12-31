#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RETIRED_ABI_MESSAGE, sha256Hex, verifyCoreWasm } from './verify-wasm.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CRATE_DIR = path.resolve(HERE, '..');
const REPO_DIR = path.resolve(CRATE_DIR, '..', '..');
const MANIFEST = path.join(CRATE_DIR, 'Cargo.toml');
const DEFAULT_TARGET_DIR = path.join(CRATE_DIR, 'target');
const WASM_REL = path.join('wasm32-unknown-unknown', 'release', 'audit_core.wasm');

export const DEFAULT_OUT_DIRS = Object.freeze({
  5: path.join(CRATE_DIR, 'dist-v5'),
});

export function parseBuildArgs(argv) {
  const args = {
    abi: 5,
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
      if (value !== '5') {
        if (value === '1' || value === '2' || value === '3' || value === '4') {
          throw new Error(`${RETIRED_ABI_MESSAGE} (received --abi ${value})`);
        }
        throw new Error(`--abi 必须是 5（${RETIRED_ABI_MESSAGE}），收到：${String(value)}`);
      }
      args.abi = 5;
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

export function buildCargoArgs({ abi = 5, manifestPath = MANIFEST } = {}) {
  if (abi !== 5) {
    throw new Error(`unsupported core ABI profile ${String(abi)}: ${RETIRED_ABI_MESSAGE}`);
  }
  return [
    'build',
    '--release',
    '--offline',
    '--locked',
    '--target',
    'wasm32-unknown-unknown',
    '--manifest-path',
    manifestPath,
  ];
}

const LINKER_GLOBAL_EXPORT_NAMES = Object.freeze(['__data_end', '__heap_base']);

function readUleb128(bytes, start) {
  let value = 0;
  let shift = 0;
  let offset = start;
  for (let i = 0; i < 5; i += 1) {
    if (offset >= bytes.length) throw new Error('truncated uleb128');
    const byte = bytes[offset++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: value >>> 0, next: offset };
    shift += 7;
  }
  throw new Error('uleb128 exceeds 5 bytes');
}

function encodeUleb128(value) {
  const out = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v > 0) byte |= 0x80;
    out.push(byte);
  } while (v > 0);
  return Buffer.from(out);
}

export function stripLinkerGlobalExports(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes.length < 8) throw new Error('truncated wasm header');
  for (const [index, expected] of [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00].entries()) {
    if (bytes[index] !== expected) throw new Error(`bad wasm header byte at ${index}`);
  }
  const chunks = [bytes.subarray(0, 8)];
  const removed = [];
  let sawExportSection = false;
  let offset = 8;
  while (offset < bytes.length) {
    const sectionStart = offset;
    const id = bytes[offset++];
    const size = readUleb128(bytes, offset);
    const payloadStart = size.next;
    const payloadEnd = payloadStart + size.value;
    if (payloadEnd > bytes.length) throw new Error(`section ${id} overruns module`);
    if (id !== 7) {
      chunks.push(bytes.subarray(sectionStart, payloadEnd));
      offset = payloadEnd;
      continue;
    }
    sawExportSection = true;
    let cursor = payloadStart;
    const count = readUleb128(bytes, cursor);
    cursor = count.next;
    const kept = [];
    for (let i = 0; i < count.value; i += 1) {
      const entryStart = cursor;
      const nameLen = readUleb128(bytes, cursor);
      cursor = nameLen.next;
      const nameEnd = cursor + nameLen.value;
      if (nameEnd > payloadEnd) throw new Error('export name overruns section');
      const name = bytes.subarray(cursor, nameEnd).toString('utf8');
      cursor = nameEnd;
      if (cursor >= payloadEnd) throw new Error('truncated export kind');
      const kind = bytes[cursor++];
      const index = readUleb128(bytes, cursor);
      cursor = index.next;
      if (kind === 3) {
        removed.push(name);
        continue;
      }
      kept.push(bytes.subarray(entryStart, cursor));
    }
    if (cursor !== payloadEnd) throw new Error('export section has trailing bytes');
    const payload = Buffer.concat([encodeUleb128(kept.length), ...kept]);
    chunks.push(Buffer.from([7]), encodeUleb128(payload.length), payload);
    offset = payloadEnd;
  }
  if (!sawExportSection) throw new Error('wasm module has no export section');
  return { bytes: Buffer.concat(chunks), removed };
}

export function assertStrippedCoreSurface(bytes) {
  const module = new WebAssembly.Module(bytes);
  const exports = WebAssembly.Module.exports(module);
  const imports = WebAssembly.Module.imports(module);
  if (imports.length !== 0) throw new Error(`expected 0 imports, got ${imports.length}`);
  const functions = exports.filter((entry) => entry.kind === 'function');
  const memories = exports.filter((entry) => entry.kind === 'memory');
  const globals = exports.filter((entry) => entry.kind === 'global');
  if (globals.length !== 0) {
    throw new Error(`expected 0 global exports, got ${globals.map((entry) => entry.name).join(', ')}`);
  }
  if (memories.length !== 1 || memories[0].name !== 'memory') {
    throw new Error(`expected exactly one memory export named "memory", got ${memories.map((m) => m.name).join(', ') || 'none'}`);
  }
  if (functions.length !== 297) throw new Error(`expected 297 function exports, got ${functions.length}`);
  if (exports.length !== 298) throw new Error(`expected 298 exports, got ${exports.length}`);
  const instance = new WebAssembly.Instance(module, {});
  const abiVersion = instance.exports.air_core_abi_version();
  const capabilities = instance.exports.air_core_capabilities() >>> 0;
  if (abiVersion !== 5) throw new Error(`air_core_abi_version()=${abiVersion}, expected 5`);
  if (capabilities !== 0x7ffffffe) {
    throw new Error(`air_core_capabilities()=${capabilities}, expected ${0x7ffffffe}`);
  }
  return {
    exports: exports.length,
    functions: functions.length,
    memories: memories.length,
    globals: 0,
    imports: 0,
    abiVersion,
    capabilities,
  };
}

function stripBuildArtifact(artifact) {
  const stripped = stripLinkerGlobalExports(readFileSync(artifact));
  const missing = LINKER_GLOBAL_EXPORT_NAMES.filter((name) => !stripped.removed.includes(name));
  const unexpected = stripped.removed.filter((name) => !LINKER_GLOBAL_EXPORT_NAMES.includes(name));
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `linker global export strip mismatch: removed [${stripped.removed.join(', ')}], ` +
        `missing [${missing.join(', ')}], unexpected [${unexpected.join(', ')}]`,
    );
  }
  assertStrippedCoreSurface(stripped.bytes);
  writeFileSync(artifact, stripped.bytes);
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
  stripBuildArtifact(artifact);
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
  const targetBase = process.env.CARGO_TARGET_DIR
    ? path.resolve(process.env.CARGO_TARGET_DIR)
    : DEFAULT_TARGET_DIR;
  const targetA = path.join(targetBase, 'determinism-a');
  const targetB = path.join(targetBase, 'determinism-b');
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
    console.log('Usage: node crates/audit-core/scripts/build-wasm.mjs [--abi 5] [--out-dir <dir>] [--deterministic | --verify-only]');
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
