import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ByteWriter } from '../../src/ir/bytes.mjs';
import {
  FLAG_TYPED_STYLE,
  LK2_KIND_DELTA,
  LK2_MAGIC,
  LK2_VERSION,
} from '../../src/ir/lk2-patch.mjs';

export const IR_TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_DIR = path.resolve(IR_TEST_DIR, '..', '..');
export const WORKTREE_ROOT = path.dirname(AUDIT_DIR);

export function isFile(target) {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function readCliOption(flagName, argv = process.argv) {
  const prefix = `${flagName}=`;
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === flagName && argv[i + 1]) return argv[i + 1];
  }
  return undefined;
}

export function mainRepoRoot() {
  try {
    const commonDir = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: path.dirname(AUDIT_DIR), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    if (commonDir) return path.resolve(path.dirname(commonDir));
  } catch {}
  return path.dirname(AUDIT_DIR);
}

export function hasTyporaMarker(root) {
  return Boolean(root) && isFile(path.join(root, 'layout-kernel', 'src', 'v2.rs'));
}

export function hasGamesMarker(root, gameId) {
  if (!root || !existsSync(root) || !statSync(root).isDirectory()) return false;
  if (gameId) return isFile(path.join(root, gameId, 'lowpoly.json'));
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && isFile(path.join(root, entry.name, 'lowpoly.json'))) return true;
  }
  return false;
}

export function resolveTyporaRoot(options = {}) {
  const env = options.env || process.env;
  const cli = options.cliPath !== undefined ? options.cliPath : readCliOption('--typora-root');
  if (cli) {
    const resolved = path.resolve(cli);
    if (!hasTyporaMarker(resolved)) throw new Error(`resolveTyporaRoot: CLI typora root missing marker layout-kernel/src/v2.rs: ${resolved}`);
    return resolved;
  }
  const envValue = options.useEnv === false ? undefined : env.AUDIT_TYPORA_ROOT;
  if (envValue) {
    const resolved = path.resolve(envValue);
    if (!hasTyporaMarker(resolved)) throw new Error(`resolveTyporaRoot: AUDIT_TYPORA_ROOT missing marker layout-kernel/src/v2.rs: ${resolved}`);
    return resolved;
  }
  const sibling = path.resolve(AUDIT_DIR, '..', 'typora-wt-audit');
  if (hasTyporaMarker(sibling)) return sibling;
  const mainRoot = mainRepoRoot();
  const fallback = path.resolve(mainRoot, 'typora-wt-audit');
  if (hasTyporaMarker(fallback)) return fallback;
  throw new Error(`resolveTyporaRoot: unable to locate typora-wt-audit with marker file (tried ${sibling}, ${fallback})`);
}

export function resolveGamesRoot(options = {}) {
  const env = options.env || process.env;
  const gameId = options.gameId;
  const cli = options.cliPath !== undefined ? options.cliPath : readCliOption('--games-root');
  if (cli) {
    const resolved = path.resolve(cli);
    if (!hasGamesMarker(resolved, gameId)) throw new Error(`resolveGamesRoot: CLI games root missing lowpoly.json marker: ${resolved}`);
    return resolved;
  }
  const envValue = options.useEnv === false ? undefined : env.AUDIT_GAMES_ROOT;
  if (envValue) {
    const resolved = path.resolve(envValue);
    if (!hasGamesMarker(resolved, gameId)) throw new Error(`resolveGamesRoot: AUDIT_GAMES_ROOT missing lowpoly.json marker: ${resolved}`);
    return resolved;
  }
  const sibling = path.resolve(AUDIT_DIR, '..', 'games');
  if (hasGamesMarker(sibling, gameId)) return sibling;
  const mainRoot = mainRepoRoot();
  const fallback = path.resolve(mainRoot, 'games');
  if (hasGamesMarker(fallback, gameId)) return fallback;
  throw new Error(`resolveGamesRoot: unable to locate games root containing lowpoly.json (tried ${sibling}, ${fallback})`);
}

// 按 v2.rs 头部与 NodeRecord 真实字段序构造预编码 LK2 Delta Insert 帧，5 字节槽位留占位。
export function buildLk2InsertTemplate({
  nodeCount = 3,
  nodeBasePlaceholder = 0,
  parentPlaceholder = 0xffffffff,
  frameId = 1,
  width = 480,
  height = 640,
  dpr = 1,
  treeKey = 'tree:tpl',
  flags = FLAG_TYPED_STYLE,
  includeParents = true,
} = {}) {
  const writer = new ByteWriter(512);
  writer.fixedAscii(LK2_MAGIC, 4);
  writer.u16(LK2_VERSION).u8(LK2_KIND_DELTA).u8(flags).u32(frameId);
  writer.f32(width).f32(height).f32(dpr);
  writer.utf8(treeKey);
  const bodyStart = writer.length;
  writer.varint(nodeCount);

  const nodeIdOffsets = [];
  const parentIdOffsets = [];
  for (let i = 0; i < nodeCount; i += 1) {
    writer.u8(0x02); // InsertNode opcode
    nodeIdOffsets.push(writer.length);
    writer.varint5(nodeBasePlaceholder);
    parentIdOffsets.push(writer.length);
    if (includeParents) writer.varint5(parentPlaceholder);
    writer.varint(i); // order
    writer.varint(1); // style_id (non-zero)
    writer.varint(1); // text_ref (non-zero)
    writer.utf8('div'); // tag str
    writer.varint(1); // col_span
    writer.varint(1); // row_span
    writer.u8(0); // NodeRecord flags = 0 (no intrinsic / first_line)
  }

  return {
    bytes: writer.finish().slice(),
    bodyStart,
    nodeIdOffsets,
    parentIdOffsets: includeParents ? parentIdOffsets : [],
  };
}
