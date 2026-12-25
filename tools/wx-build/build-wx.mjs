#!/usr/bin/env node
// audit 最小 wx 构建链路（纯 Node，无第三方依赖）：
// - 主包：game.json + project.config.json + game.js（小游戏 IIFE 启动器，
//   触发 wx.loadSubpackage 加载分包；分包根 game.js 在成功时自动执行）
// - 分包：games/<id>/ 下放 IR 模板数据 package.bin
//   （AIR1 .bin 原样入包，不 gzip、不 JSON 化；docs/07 §3.4/§9.4）
// - 模板数据来源（互斥）：`--ir <path.air1>` 显式单个模板包（构建期校验
//   openContainer 通过后才写入），或 `--templates <dir>` 目录下 *.air1
//   按文件名排序的确定性多模板模式（每个包生成 games/<id>/package.bin），
//   或 `--synthetic` 最小合法夹具。
// - 构建完成后以 fail 级语义调用既有 wx-package-gate
//   （runPackageGate）核验产物目录：任一硬门失败即以非零退出码结束
//   （docs/07 §2.1/§2.2/§9.4 第 2 条，绝不 warn 放行）。
//
// 产物默认写 out/wx-build/（gitignored，见 audit/.gitignore）。
// 证据层级：L1-static-file-bytes-only（package-gate 口径）——仅证明字节
// 归属与尺寸门，不证明 L3 模拟器/L4 真机分包加载（docs/07 §8.2）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildContainer, buildStringsSection, openContainer } from '../../src/ir/container.mjs';
import { SEC_ENV_BIND, SEC_STRINGS } from '../../src/ir-loader/format.mjs';
import { runPackageGate } from '../wx-package-gate/package-gate.mjs';

export const WX_BUILD_SCHEMA_VERSION = 'audit-wx-build/1';
export const WX_BUILD_EVIDENCE_LAYER = 'L1-static-file-bytes-only';
export const DEFAULT_OUT_DIR = 'out/wx-build';

const GAME_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

// P2-1（R2 评审）：--out 路径守卫。历史教训是无校验 rmSync 全目录删除曾
// 清空过传入目录；现改为 (1) 拒绝 outDir === cwd、文件系统根，(2) 拒绝
// outDir 为 cwd 或任一输入路径的祖先目录，(3) 对已存在非空且无 wx-build
// 标记的 outDir 拒绝（需显式 --force），(4) 清理只删固定已知生成项
// （game.json/project.config.json/game.js/games/），绝不递归删除用户目录本体。
export const WX_BUILD_MARKER_FILE = 'wx-build.marker.json';
export const WX_BUILD_MARKER_SCHEMA = 'audit-wx-build-out/1';
export const WX_BUILD_KNOWN_GENERATED = Object.freeze([
  'game.json',
  'project.config.json',
  'game.js',
  'games',
]);

export const EXIT_OK = 0;
export const EXIT_BUILD_FAILED = 1;
export const EXIT_USAGE_ERROR = 2;

export class WxBuildError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'WxBuildError';
    this.code = code || 'WX_BUILD_ERROR';
  }
}

function toPosix(p) {
  return String(p).replace(/\\/g, '/');
}

function assertGameId(id, label) {
  if (typeof id !== 'string' || !GAME_ID_RE.test(id)) {
    throw new WxBuildError(`${label}: invalid game id "${String(id)}" (expected ${GAME_ID_RE})`, 'WX_BUILD_INVALID_GAME_ID');
  }
  return id;
}

function normalizeComparablePath(absPath) {
  const resolved = path.resolve(String(absPath)).replace(/\\/g, '/');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathWithinOrEqual(childAbs, parentAbs) {
  const child = normalizeComparablePath(childAbs);
  const parent = normalizeComparablePath(parentAbs);
  if (child === parent) return true;
  const prefix = parent.endsWith('/') ? parent : `${parent}/`;
  return child.startsWith(prefix);
}

function assertSafeOutDir({ cwdAbs, outDirAbs, inputPaths, force }) {
  const outNorm = normalizeComparablePath(outDirAbs);
  const rootNorm = normalizeComparablePath(path.parse(path.resolve(outDirAbs)).root);
  if (outNorm === rootNorm) {
    throw new WxBuildError(`--out "${outDirAbs}" is the filesystem root; refusing to use it as a build output directory`, 'WX_BUILD_INVALID_OUT_DIR');
  }
  if (outNorm === normalizeComparablePath(cwdAbs)) {
    throw new WxBuildError(`--out "${outDirAbs}" equals the working directory; refusing to clean it (pass a dedicated subdirectory such as out/wx-build)`, 'WX_BUILD_INVALID_OUT_DIR');
  }
  if (isPathWithinOrEqual(cwdAbs, outDirAbs)) {
    throw new WxBuildError(`--out "${outDirAbs}" is the working directory or an ancestor of it; refusing to clean it`, 'WX_BUILD_INVALID_OUT_DIR');
  }
  for (const inputAbs of inputPaths || []) {
    if (inputAbs && isPathWithinOrEqual(inputAbs, outDirAbs)) {
      throw new WxBuildError(`--out "${outDirAbs}" contains template input "${inputAbs}" (it is the input or an ancestor of it); refusing to clean it`, 'WX_BUILD_INVALID_OUT_DIR');
    }
  }
  let stat;
  try {
    stat = fs.statSync(outDirAbs);
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return;
    throw e;
  }
  if (!stat.isDirectory()) {
    throw new WxBuildError(`--out "${outDirAbs}" exists and is not a directory; refusing to overwrite it`, 'WX_BUILD_INVALID_OUT_DIR');
  }
  const entries = fs.readdirSync(outDirAbs);
  if (entries.length === 0) return;
  if (entries.includes(WX_BUILD_MARKER_FILE)) return;
  if (force !== true) {
    throw new WxBuildError(
      `--out "${outDirAbs}" already exists, is non-empty, and has no ${WX_BUILD_MARKER_FILE} marker; refusing to write into it (nothing was deleted). Empty the directory, remove it, or pass --force to reuse it (only known generated entries are refreshed).`,
      'WX_BUILD_INVALID_OUT_DIR',
    );
  }
}

function cleanWxBuildOutDir(outDirAbs, force) {
  fs.mkdirSync(outDirAbs, { recursive: true });
  const entries = fs.readdirSync(outDirAbs);
  if (entries.length > 0 && !entries.includes(WX_BUILD_MARKER_FILE) && force !== true) {
    throw new WxBuildError(
      `--out "${outDirAbs}" already exists, is non-empty, and has no ${WX_BUILD_MARKER_FILE} marker; refusing to write into it (nothing was deleted). Empty the directory, remove it, or pass --force to reuse it (only known generated entries are refreshed).`,
      'WX_BUILD_INVALID_OUT_DIR',
    );
  }
  for (const name of WX_BUILD_KNOWN_GENERATED) {
    fs.rmSync(path.join(outDirAbs, name), { recursive: true, force: true });
  }
}


// 构造最小合法 AIR1 模板字节（供默认/测试夹具；真实调用方传 --ir 时校验后原样写）。
export function buildMinimalAir1(options = {}) {
  const strings = Array.isArray(options.strings) && options.strings.length > 0
    ? options.strings.map((s) => String(s))
    : ['audit-wx-build-template'];
  const envBind = new Uint32Array(8);
  envBind[0] = 1; // version marker
  envBind[1] = options.windowWidth !== undefined ? Math.round(Number(options.windowWidth)) : 390;
  envBind[2] = options.windowHeight !== undefined ? Math.round(Number(options.windowHeight)) : 844;
  const buf = buildContainer([
    { sectionType: SEC_ENV_BIND, elementStride: 32, elementCount: 1, bytes: new Uint8Array(envBind.buffer) },
    buildStringsSection(strings, SEC_STRINGS),
  ]);
  return new Uint8Array(buf);
}

function validateAir1Bytes(bytes, label) {
  // 复用容器打开校验（magic/header/目录）；只读不修改。
  try {
    return openContainer(bytes);
  } catch (e) {
    throw new WxBuildError(`${label}: invalid AIR1 container: ${e && e.message ? e.message : String(e)}`, 'WX_BUILD_INVALID_AIR1');
  }
}

export function slugFromAir1Path(p) {
  const base = path.basename(String(p)).replace(/\.air1$/i, '').replace(/[^a-zA-Z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!base) throw new WxBuildError(`slugFromAir1Path: cannot derive a game id from "${String(p)}"`, 'WX_BUILD_INVALID_GAME_ID');
  const id = base;
  return assertGameId(id.toLowerCase(), 'slugFromAir1Path');
}

function assertInputModeExclusive(options) {
  const modes = [];
  const hasIr = Array.isArray(options.ir) ? options.ir.length > 0 : Boolean(options.ir);
  if (hasIr) modes.push('--ir');
  if (options.templatesDir) modes.push('--templates');
  if (options.synthetic === true) modes.push('--synthetic');
  if (modes.length > 1) {
    throw new WxBuildError(`input modes are mutually exclusive, got ${modes.join(' + ')} (pass exactly one of --ir / --templates / --synthetic)`, 'WX_BUILD_INVALID_INPUT_MODE');
  }
}

export function collectTemplateInputs(options = {}) {
  assertInputModeExclusive(options);
  const cwd = path.resolve(options.cwd || process.cwd());
  const inputs = [];
  const hasIrInput = Array.isArray(options.ir) ? options.ir.length > 0 : Boolean(options.ir);
  if (hasIrInput) {
    const list = Array.isArray(options.ir) ? options.ir : [options.ir];
    for (const p of list) {
      const abs = path.resolve(cwd, String(p));
      inputs.push({ sourcePath: abs, gameId: options.gameId ? assertGameId(options.gameId, '--game') : slugFromAir1Path(abs) });
    }
    return inputs;
  }
  if (options.templatesDir) {
    const dir = path.resolve(cwd, String(options.templatesDir));
    let entries;
    try {
      const st = fs.statSync(dir);
      if (!st.isDirectory()) throw new WxBuildError(`--templates "${String(options.templatesDir)}" is not a directory`, 'WX_BUILD_INVALID_TEMPLATES_DIR');
      entries = fs.readdirSync(dir);
    } catch (e) {
      if (e instanceof WxBuildError) throw e;
      throw new WxBuildError(`--templates directory not found: ${dir} (${e && e.message ? e.message : String(e)})`, 'WX_BUILD_INVALID_TEMPLATES_DIR');
    }
    const names = entries.filter((n) => n.toLowerCase().endsWith('.air1')).sort();
    for (const n of names) {
      inputs.push({ sourcePath: path.join(dir, n), gameId: slugFromAir1Path(n) });
    }
    return inputs;
  }
  if (options.synthetic === true) {
    const id = assertGameId(options.gameId || 'audit-smoke', '--game');
    return [{ sourcePath: null, gameId: id, synthetic: true }];
  }
  return [];
}

export function loadTemplateBytes(item, options = {}) {
  if (item.synthetic) {
    return buildMinimalAir1({ strings: options.syntheticStrings });
  }
  const label = `template ${item.gameId} (${item.sourcePath})`;
  let stat;
  try {
    stat = fs.statSync(item.sourcePath);
  } catch (e) {
    throw new WxBuildError(`${label}: cannot stat input: ${e.message}`, 'WX_BUILD_INPUT_NOT_FOUND');
  }
  if (!stat.isFile()) throw new WxBuildError(`${label}: input is not a file`, 'WX_BUILD_INPUT_NOT_FILE');
  const buf = fs.readFileSync(item.sourcePath);
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  validateAir1Bytes(bytes.slice(), label);
  return bytes.slice();
}

function writeTextFile(absPath, text) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, text, 'utf8');
}

function writeBytesFile(absPath, bytes) {
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, bytes);
}

export function launcherGameJs(plan) {
  // 小游戏主包启动器（纯 IIFE，无 App()）：触发 wx.loadSubpackage；
  // 分包根 game.js 由宿主在加载成功时自动执行，载荷读取面走
  // src/platform/wx/wx-entry.mjs 契约（AIR1 经 openContainer 解析）。
  // 零/单文件 vm 沙箱（仅 console/module/exports/wx）可直接执行本脚本。
  const names = (plan && plan.templates ? plan.templates : []).map((t) => t.gameId);
  return [
    '(function () {',
    "  'use strict';",
    '  // audit wx-build launcher (generated). Evidence: L1-static-file-bytes-only;',
    '  // not L3 simulator / L4 device proof. Subpackage roots auto-execute on',
    '  // loadSubpackage success; payload reads go through wx-entry contract.',
    `  var SUBPACKAGES = ${JSON.stringify(names)};`,
    "  var wxApi = (typeof wx !== 'undefined' && wx) ? wx : null;",
    "  if (wxApi && typeof wxApi.loadSubpackage === 'function') {",
    '    SUBPACKAGES.forEach(function (name) {',
    '      wxApi.loadSubpackage({',
    '        name: name,',
    '        success: function () {',
    "          console.log('[audit-wx-build] subpackage loaded: ' + name);",
    '        },',
    '        fail: function (error) {',
    "          console.error('[audit-wx-build] subpackage load failed: ' + name, error);",
    '        }',
    '      });',
    '    });',
    '  } else {',
    "    console.log('[audit-wx-build] launcher: wx.loadSubpackage unavailable in this host');",
    '  }',
    '})();',
    '',
  ].join('\n');
}

function subpackageGameJs(gameId) {
  return [
    "'use strict';",
    `// audit wx-build subpackage entry for ${gameId} (generated).`,
    '// Exports a factory; module top level must not create canvas/GL/rAF',
    '// (docs/07 §3.2: subpackage modules are cached and never unloaded).',
    'module.exports = function startAuditWxSubpackage() {',
    `  return { gameId: ${JSON.stringify(gameId)} };`,
    '};',
    '',
  ].join('\n');
}

export function planWxBuild(options = {}) {
  const cwdAbs = path.resolve(options.cwd || process.cwd());
  const outDir = path.resolve(cwdAbs, options.outDir || DEFAULT_OUT_DIR);
  const templates = collectTemplateInputs(options);
  if (templates.length === 0) {
    throw new WxBuildError('no template inputs (pass --ir <path.air1>, --templates <dir>, or --synthetic)', 'WX_BUILD_NO_INPUT');
  }
  const seen = new Set();
  for (const t of templates) {
    if (seen.has(t.gameId)) throw new WxBuildError(`duplicate game id "${t.gameId}" in inputs`, 'WX_BUILD_DUPLICATE_GAME_ID');
    seen.add(t.gameId);
  }
  if (options.appId !== undefined && options.appId !== null && (typeof options.appId !== 'string' || !options.appId.trim())) {
    throw new WxBuildError('--appid must be a non-empty string', 'WX_BUILD_INVALID_APPID');
  }
  assertSafeOutDir({
    cwdAbs,
    outDirAbs: outDir,
    inputPaths: templates.map((t) => t.sourcePath).filter(Boolean),
    force: options.force === true,
  });
  return {
    outDir,
    appId: options.appId || 'audit-wx-build',
    templates,
    runGate: options.runGate !== false,
    force: options.force === true,
  };
}

export function buildWxPackage(options = {}) {
  const plan = planWxBuild(options);
  const outDir = plan.outDir;

  // 1) 先对全部模板校验并载入字节（非法 AIR1 在写任何文件之前即拒绝，
  //    outDir 不留半成品）。2) 校验通过后只删除已知生成项并重写，
  //    避免同目录重建残留旧分包污染包体门（P2-1：不递归删 outDir 本体）。
  const loadedTemplates = plan.templates.map((item) => ({
    item,
    bytes: loadTemplateBytes(item, options),
  }));

  cleanWxBuildOutDir(outDir, plan.force === true);

  const manifest = {
    deviceOrientation: 'portrait',
    workers: '',
    subpackages: plan.templates.map((t) => ({
      name: t.gameId,
      root: `games/${t.gameId}`,
    })),
  };
  const projectConfig = {
    appid: plan.appId,
    compileType: 'game',
    libVersion: '3.4.9',
    packOptions: { ignore: [] },
    setting: { urlCheck: false, es6: true },
  };

  const written = [];
  writeTextFile(path.join(outDir, 'game.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  written.push('game.json');
  writeTextFile(path.join(outDir, 'project.config.json'), `${JSON.stringify(projectConfig, null, 2)}\n`);
  written.push('project.config.json');
  writeTextFile(path.join(outDir, 'game.js'), launcherGameJs(plan));
  written.push('game.js');

  const air1Manifest = [];
  for (const { item, bytes } of loadedTemplates) {
    const binRel = `games/${item.gameId}/package.bin`;
    writeBytesFile(path.join(outDir, binRel), bytes);
    written.push(binRel);
    const entryRel = `games/${item.gameId}/game.js`;
    writeTextFile(path.join(outDir, entryRel), subpackageGameJs(item.gameId));
    written.push(entryRel);
    air1Manifest.push({
      gameId: item.gameId,
      source: item.synthetic ? '(synthetic)' : toPosix(path.relative(path.resolve(options.cwd || process.cwd()), item.sourcePath)),
      relPath: binRel,
      bytes: bytes.byteLength,
    });
  }

  const marker = {
    schema: WX_BUILD_MARKER_SCHEMA,
    tool: 'audit/tools/wx-build/build-wx.mjs',
    schemaVersion: WX_BUILD_SCHEMA_VERSION,
  };
  writeTextFile(path.join(outDir, WX_BUILD_MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`);
  written.push(WX_BUILD_MARKER_FILE);

  const buildInfo = {
    schemaVersion: WX_BUILD_SCHEMA_VERSION,
    evidenceLayer: WX_BUILD_EVIDENCE_LAYER,
    outDir,
    appId: plan.appId,
    subpackages: manifest.subpackages,
    air1: air1Manifest,
    files: written,
    markerFile: WX_BUILD_MARKER_FILE,
  };

  let gate = null;
  if (plan.runGate) {
    gate = runPackageGate({ dir: outDir });
    buildInfo.gatePass = gate.pass;
    buildInfo.gateExitCode = gate.exitCode;
    buildInfo.gateActual = gate.actual;
  }
  return { buildInfo, gate, outDir };
}

export function parseBuildWxArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError('argv must be an array');
  const options = { ir: [], templatesDir: null, outDir: null, gameId: null, appId: null, synthetic: false, noGate: false, force: false, help: false };
  const needValue = (flag, idx) => {
    const v = argv[idx + 1];
    if (typeof v !== 'string' || !v || (v.startsWith('--') && v !== '--')) throw new Error(`option ${flag} requires a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') throw new Error(`CLI argument at index ${i} must be a string`);
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--synthetic') { options.synthetic = true; continue; }
    if (arg === '--no-gate') { options.noGate = true; continue; }
    if (arg === '--force') { options.force = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq > 0 && arg.startsWith('--') ? arg.slice(0, eq) : arg;
    if (flag === '--ir' || flag === '--templates' || flag === '--out' || flag === '--game' || flag === '--appid') {
      let value;
      if (eq > 0 && arg.startsWith('--')) value = arg.slice(eq + 1);
      else { value = needValue(flag, i); i += 1; }
      if (!value || value.startsWith('--')) throw new Error(`option ${flag} requires a value`);
      if (flag === '--ir') options.ir.push(value);
      else if (flag === '--templates') {
        if (options.templatesDir) throw new Error('option --templates may be specified only once');
        options.templatesDir = value;
      } else if (flag === '--out') {
        if (options.outDir) throw new Error('option --out may be specified only once');
        options.outDir = value;
      } else if (flag === '--game') {
        if (options.gameId) throw new Error('option --game may be specified only once');
        options.gameId = value;
      } else if (flag === '--appid') {
        if (options.appId) throw new Error('option --appid may be specified only once');
        options.appId = value;
      }
      continue;
    }
    throw new Error(`unknown option: ${arg}`);
  }
  return options;
}

export function usageText() {
  return [
    'Usage:',
    '  node tools/wx-build/build-wx.mjs --ir <path.air1> [--game <id>] [--out <dir>] [--appid <id>] [--force]',
    '  node tools/wx-build/build-wx.mjs --templates <dir> [--out <dir>] [--force]',
    '  node tools/wx-build/build-wx.mjs --synthetic [--game <id>] [--out <dir>] [--force]',
    '',
    'Output layout (default out/wx-build/, gitignored):',
    '  game.json / project.config.json / game.js (main package launcher)',
    '  games/<id>/package.bin (AIR1 bytes, uncompressed) + games/<id>/game.js',
    '  wx-build.marker.json (marks a directory as a wx-build output)',
    '',
    '--out safety: the target must not equal the working directory, be the',
    'filesystem root, or contain templates/inputs. A pre-existing non-empty',
    'directory without wx-build.marker.json is refused unless --force is',
    'passed; rebuilds only refresh known generated entries and never delete',
    'unknown files.',
    '',
    'After writing, the existing wx-package-gate (fail-level) validates the',
    'output directory; any size failure exits non-zero. Pass --no-gate only',
    'for layout debugging (report then does not prove package limits).',
    '',
    'Evidence: L1-static-file-bytes-only. Not L3 simulator or L4 device proof.',
    'Exit codes: 0 ok, 1 build/gate failure, 2 usage/input error.',
  ].join('\n');
}

export function runCli(argv, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const cwd = io.cwd || process.cwd();
  let opts;
  try {
    opts = parseBuildWxArgs(argv);
  } catch (e) {
    stderr.write(`[wx-build] CLI error: ${e.message}\n${usageText()}\n`);
    return EXIT_USAGE_ERROR;
  }
  if (opts.help) { stdout.write(`${usageText()}\n`); return EXIT_OK; }
  try {
    const { buildInfo, gate } = buildWxPackage({
      cwd,
      ir: opts.ir.length ? opts.ir : undefined,
      templatesDir: opts.templatesDir,
      synthetic: opts.synthetic,
      gameId: opts.gameId,
      appId: opts.appId,
      outDir: opts.outDir || DEFAULT_OUT_DIR,
      force: opts.force === true,
      runGate: !opts.noGate,
    });
    stdout.write(`[wx-build] wrote ${buildInfo.files.length} file(s) to ${buildInfo.outDir}\n`);
    for (const f of buildInfo.air1) {
      stdout.write(`  air1 ${f.gameId}: ${f.bytes} B -> ${f.relPath} (source: ${f.source})\n`);
    }
    if (gate) {
      stdout.write(`[wx-build] package gate: ${gate.pass ? 'PASS' : 'FAIL'} (exitCode=${gate.exitCode}); main=${gate.actual.mainBytes} B total=${gate.actual.totalBytes} B\n`);
      if (!gate.pass) {
        for (const f of gate.failures) stdout.write(`  FAIL [${f.code}] ${f.message}\n`);
        stderr.write('[wx-build] FAIL: package size gate failed; see failures above.\n');
        return EXIT_BUILD_FAILED;
      }
    } else {
      stdout.write('[wx-build] package gate skipped (--no-gate); size limits not proven.\n');
    }
    stdout.write('[wx-build] PASS (L1-static-file-bytes-only; L3/L4 not verified).\n');
    return EXIT_OK;
  } catch (e) {
    if (e instanceof WxBuildError) {
      stderr.write(`[wx-build] build error [${e.code}]: ${e.message}\n`);
      return e.code && String(e.code).startsWith('WX_BUILD_INVALID') ? EXIT_USAGE_ERROR : EXIT_BUILD_FAILED;
    }
    if (e instanceof Error && (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'EACCES')) {
      stderr.write(`[wx-build] input error [${e.code}]: ${e.message}\n`);
      return EXIT_USAGE_ERROR;
    }
    stderr.write(`[wx-build] unexpected error: ${e && e.message ? e.message : String(e)}\n`);
    return EXIT_BUILD_FAILED;
  }
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : null;
if (invoked && invoked === path.resolve(fileURLToPath(import.meta.url))) {
  process.exitCode = runCli(process.argv.slice(2));
}
