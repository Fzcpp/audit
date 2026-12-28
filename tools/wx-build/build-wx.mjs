#!/usr/bin/env node
// audit 最小 wx 构建链路（纯 Node，无第三方依赖）：
// - 主包：game.json + project.config.json + game.js（小游戏 IIFE 启动器，
//   触发 wx.loadSubpackage 加载分包；分包根 game.js 在成功时自动执行）；
//   M425：可选共享引擎 bundle 写到主包 shared/audit-engine.js（ES2018/CommonJS
//   静态打包，由 tools/wx-build/engine-bundle.mjs 生成；分包 game.js 在工厂内
//   惰性 require 它并共享同一 CommonJS 模块缓存），以及可重复的 --wasm 资产入包。
// - 分包：games/<id>/ 下放 IR 模板数据 package.bin
//   （AIR1 .bin 原样入包，不 gzip、不 JSON 化；docs/07 §3.4/§9.4）
// - 模板数据来源（互斥）：`--ir <path.air1>` 显式单个模板包（构建期校验
//   openContainer 通过后才写入），或 `--templates <dir>` 目录下 *.air1
//   按文件名排序的确定性多模板模式（每个包生成 games/<id>/package.bin），
//   或 `--synthetic` 最小合法夹具。
// - 可选探针资产：`--wasm <host.wasm[.br]>`（可重复；保留 M288 单 --wasm
//   语义）/ `--font <host.ttf>` 是宿主文件路径，构建时拷入包内（目标路径缺省取
//   basename / fonts/<basename>，--wasm-out / --font-out 与 --wasm 按出现顺序
//   位置配对覆盖，数量必须一致）；目标路径拒绝 .. 段、POSIX 绝对前缀、
//   盘符/scheme 前缀、尾随空格/点段、Windows 保留设备名段，以及与生成条目
//   （game.json/project.config.json/game.js/wx-build.marker.json/games/**
//   /shared/**）冲突的保留目标（R3 P2-1 + M425）；校验在 plan 阶段
//   （clean/写文件之前）。缺失宿主文件在写任何文件之前即拒绝。启动器探针仅在
//   对应资产入包后才触达 WXWebAssembly.instantiate / wx.loadFont（R2 P2-2/P2-3）。
//   M478：可选 `--probe-font minimal` 在构建期由纯 JS 确定性生成 400 B 最小合法
//   探针 TTF（tools/wx-build/minimal-font.mjs），默认写入包内 fonts/minimal.ttf
//   （--font-out 可覆盖），走与 --font 相同的目标路径守卫、launcher FONT_PATH /
//   probe loadFont 行与 copiedAssets {kind:'font', source:'(generated:minimal)',
//   dest, bytes} 记录；默认关闭，与 --font 互斥（冲突即报错），不依赖宿主字体、
//   不提交二进制。wx.loadFont（L3/L4）是否接受该最小 TTF 属未证实待验。
//   M482：`--subpackage-font <games/<id>/fonts/<name>.ttf>` 支持分包字体资产
//   （docs/07 §7.1：子集 TTF 放各游戏分包根，`wx.loadFont("games/<id>/fonts/<name>.ttf")`
//   必须在对应 loadSubpackage 成功之后调用）。目标只接受受控形态
//   games/<id>/fonts/<name>.ttf（<id> 必须是本次构建已声明分包，<name> 为
//   [A-Za-z0-9][A-Za-z0-9._-]*.ttf），字节来源恰好是 `--subpackage-font-source
//   <host.ttf>`（拷入）或 `--subpackage-probe-font minimal`（构建期纯 JS 生成
//   400 B 最小 TTF）之一；不提供 declared-only 预置模式（games/ 是已知生成目录，
//   每次重建都会 clean，显式来源避免预置文件被静默删除）。launcher 仅在匹配
//   分包的 loadSubpackage success 回调末调用 wx.loadFont(分包路径) 并输出
//   `[audit-wx-build] probe subpackage loadFont family=<family> path=<p> name=<id>`
//   （loadSubpackage fail / 未加载不调用；主包 --font/--probe-font 的 FONT_PATH /
//   `probe loadFont family=` 行与 --font-out games/** 拒绝语义不变）。路径守卫在
//   planWxBuild 写盘/clean 之前 fail-closed（WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH /
//   WX_BUILD_INVALID_SUBPACKAGE_FONT_SOURCE / WX_BUILD_INVALID_SUBPACKAGE_PROBE_FONT /
//   WX_BUILD_INVALID_SUBPACKAGE_FONT_CONFLICT），copiedAssets 记录 {kind:'font',
//   source, dest, bytes}，buildInfo.subpackageFont 记录 gameId/dest/source/bytes/
//   sha256（生成式含 variant）。子包字体路径形态的 wx.loadFont 真实行为（L3/L4）
//   不在本开关证明范围内（未证实待验）。
// - 可选引擎 bundle：`--engine-entry <host.mjs>`（或 `--engine-bundle [<host.mjs>]`，
//   默认入口 tools/wx-build/engine-entry.mjs）在 plan 阶段静态打包到主包
//   shared/audit-engine.js；引擎入口/相对导入缺失、非相对导入、动态 import、
//   残留非 ES2018 语法一律 fail-closed（不清理旧产物、不写半成品）。M437：
//   带引擎 bundle 时主包 game.js 在 loadSubpackage 前 require 它并调用导出的
//   boot 预热入口（双 wasm 包路径 instantiate → 零模板 mountTree 预热 →
//   dispose/disposeAll），按 docs/06 §2.4.3 输出 [audit-wx-engine] boot prewarm
//   ok/failed 结构化日志；预热失败 fail-closed（不伪造 ok、不加载分包）。无
//   --engine-bundle 时仍走 M288 纯探针启动器（行为不变）。M444：带引擎 bundle 时
//   分包 games/<id>/game.js 工厂额外导出带计时的 mount 入口（mount / createGame），
//   经共享 bundle 的 M431 withMountTiming 输出 [audit-wx-engine] mount game=<id>
//   ... 行，缺失/异常 timing API fail-closed；无 bundle 时分包入口保持不变。
//   M450：子包 factory / createGame 的 timing 选项额外接受可选 renderer（M442
//   wx-mount-renderer 或等价 { renderFrame } 对象）并透传 withMountTiming 测得
//   frameMs（frameMsStatus=measured/renderer=wired）；renderer 缺省时 frameMs
//   仍为 null/not-measured/not-wired；renderer 抛错/非法与伪造 frameMs 一律
//   fail-closed；无 engine bundle 输出仍与 M288/M425 逐字节一致。
//   M459：带 engine bundle 时子包 factory / createGame 额外导出 mountEntries(entries,
//   options)，延迟 require 共享 bundle 的 M454 mountPipeline.createWxMountPipeline，
//   以 M431 withMountTiming 包装 pipeline.renderer 门面（renderFrame 由同一注入
//   clock 计时得到 frameMs），默认经 wx.createCanvas() 取 canvas、缺省从
//   games/<id>/package.bin 读取 AIR1 字节作 bundle（可注入 canvas/host/bundle/
//   kernelSession/kernelExports/clock/log）；成功 outcome.result 为所建 pipeline
//   （dispose()/getStats()）；缺 canvas/WebGL2/引擎 pipeline API/
//   bundle/kernel 时 fail-closed 结构化错误；M425/M437/M444 既有导出形状与惰性
//   require 字面量保持不变；无 engine bundle 输出逐字节不变。
//   M468：带 engine bundle 的主包 launcher 在 boot prewarm ok + loadSubpackage
//   success + `[audit-wx-build] subpackage loaded` 之后、legacy 探针之前插入 L3
//   mount 探针：读取 games/<id>/package.bin AIR1 字节（仅当包内 SEC_TEMPLATES
//   templateCount > 0 时激活；旧 minimal AIR1 无模板或 engine stub 无 mount API
//   时静默跳过，输出与既有行为一致），用 wx.createCanvas() + boot 结果暴露的
//   layoutExports 经共享 bundle 的 M454 mountPipeline.createWxMountPipeline
//   创建 pipeline（AIR1 字节作 bundle，entry 取首模板 air1T0），再由 M431
//   withMountTiming 包裹 pipeline.mount 与 pipeline.renderer 门面：renderer 真正
//   renderFrame 时用同一 clock 测得 frameMs，成功走 console.log 输出一行
//   `[audit-wx-engine] mount game=<id> syncMs=<n> frameMs=<n> frameMsStatus=measured ...`
//   并在结束后 dispose pipeline；缺 canvas/WebGL2/kernelExports/模板数据异常、
//   withMountTiming 非实测 frameMs（frameMs=null/not-measured）或返回不一致结果
//   一律 fail-closed 输出 `[audit-wx-engine] mount failed game=<id> code=<CODE>
//   stage=null message="..."` 到 console.error，绝不伪造 ok 行，且继续执行
//   legacy runProbe 日志；探针整体包 try/catch 绝不抛错中断启动器。
// - 构建完成后以 fail 级语义调用既有 wx-package-gate
//   （runPackageGate）核验产物目录：任一硬门失败即以非零退出码结束
//   （docs/07 §2.1/§2.2/§9.4 第 2 条，绝不 warn 放行）。
//
// 产物默认写 out/wx-build/（gitignored，见 audit/.gitignore）。
// 证据层级：L1-static-file-bytes-only（package-gate 口径）——仅证明字节
// 归属与尺寸门，不证明 L3 模拟器/L4 真机分包加载（docs/07 §8.2）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { buildContainer, buildStringsSection, openContainer } from '../../src/ir/container.mjs';
import { SEC_ENV_BIND, SEC_STRINGS } from '../../src/ir-loader/format.mjs';
import { PROBE_LOG_PREFIX, WASM_URL_RE } from '../../src/platform/wx/wx-entry.mjs';
import {
  AUDIT_WASM_PACKAGE_PATHS,
  LEGACY_TYPORA_WASM_BASENAME,
  isLegacyTyporaWasmPath,
  runPackageGate,
} from '../wx-package-gate/package-gate.mjs';
import {
  ENGINE_BUNDLE_PACKAGE_PATH,
  EngineBundleError,
  bundleEngine,
} from './engine-bundle.mjs';
import { PROBE_FONT_VARIANTS, buildProbeFont } from './minimal-font.mjs';

export const WX_BUILD_SCHEMA_VERSION = 'audit-wx-build/1';
export const WX_BUILD_EVIDENCE_LAYER = 'L1-static-file-bytes-only';
export const WX_BUILD_ENGINE_BUNDLE_PATH = ENGINE_BUNDLE_PACKAGE_PATH;
export const WX_BUILD_DEFAULT_ENGINE_ENTRY = 'tools/wx-build/engine-entry.mjs';

// L3 探针在模拟器中必须保持最小面：默认绝不伪造真实 appid（仅占位值
// audit-wx-build，真实测试号由调用方经 --appid / options.appid 注入），
// game.json 默认不写空 workers 键（模拟器 code 10009，M286 实测，B2）。
export const WX_BUILD_DEFAULT_APPID = 'audit-wx-build';
export const DEFAULT_OUT_DIR = 'out/wx-build';

// M1460: canonical audit wasm staging. Runtime boot/loader look for the
// bare package-root filenames below (wx-engine-boot BOOT_PREWARM_WASM_PATHS);
// build-wx stages the committed crates dist files there by default so a
// package built from this repo actually satisfies the runtime paths.
// Re-exported from the gate's single source so build manifest, gate and
// runtime paths cannot drift apart (tests pin runtime literals too).
export const WX_BUILD_AUDIT_WASM_PATHS = AUDIT_WASM_PACKAGE_PATHS;
export const WX_BUILD_LEGACY_WASM_BASENAME = LEGACY_TYPORA_WASM_BASENAME;

const AUDIT_DIST_WASM = Object.freeze({
  layout: Object.freeze({
    logicalName: 'layout',
    packagePath: AUDIT_WASM_PACKAGE_PATHS.layout,
    distRel: ['crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm'],
  }),
  font: Object.freeze({
    logicalName: 'font',
    packagePath: AUDIT_WASM_PACKAGE_PATHS.font,
    distRel: ['crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'],
  }),
});

export function auditDistWasmPath(logicalName) {
  const spec = AUDIT_DIST_WASM[logicalName];
  if (!spec) {
    throw new WxBuildError(
      `unknown audit wasm logical name "${String(logicalName)}" (expected layout/font)`,
      'WX_BUILD_INVALID_AUDIT_WASM',
    );
  }
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', ...spec.distRel);
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function assertNotLegacyWasmDest(dest, label) {
  if (isLegacyTyporaWasmPath(dest)) {
    throw new WxBuildError(
      `${label}: "${dest}" is the legacy typora '${LEGACY_TYPORA_WASM_BASENAME}' (tools-only); it must never ship in a wx game package (M1460)`,
      'WX_BUILD_INVALID_WASM_URL',
    );
  }
}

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
  ENGINE_BUNDLE_PACKAGE_PATH,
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

// 探针日志前缀 / wasm 路径正则的单一事实源在 src/platform/wx/wx-entry.mjs
// （R2 非阻塞项：此前两处各定义一份靠测试钉住，现改为直接导入并转发）。
export { PROBE_LOG_PREFIX, WASM_URL_RE };

// R2 P2-1：options.workers / wasm / font 校验必须在 cleanWxBuildOutDir（及任何
// 写文件）之前完成，非法值不得删除旧产物或留下半成品——校验集中在
// planWxBuild / validate* 中，buildWxPackage 只消费校验后计划。

export function validateWorkersOption(workers) {
  if (workers === undefined || workers === null || workers === '') return undefined;
  if (typeof workers === 'string' && workers.trim()) return workers;
  if (Array.isArray(workers) && workers.length > 0 && workers.every((w) => typeof w === 'string' && w.trim())) return workers;
  throw new WxBuildError("options.workers must be a non-empty string or a non-empty array of non-empty strings; undefined/null/'' is omitted from game.json (an explicitly empty array [] is rejected, not silently dropped)", 'WX_BUILD_INVALID_WORKERS');
}

// 段级安全守卫（R3 P2-1，与 assertSafePackageRelPath 共用）：前导 '/' 显式
// 拒绝（不再规范化吞掉，与 normalizeSubpackageRoot 同口径；运行时 wx-entry
// readPackageFile 的读侧规范化不受影响）。段级校验与 tools/wx-package-gate 的
// normalizeSubpackageRoot 对齐：拒空/NUL、盘符/scheme、'.'/'..' 与空段、
// 控制字符/非法字符、尾随空格/点段、Windows 保留设备名段；反斜杠先经
// toPosix 归一为 '/' 再逐段检查（故穿越段同样被拒）。只做路径安全，不做
// 保留目标判断（由调用方按资产类型追加）。
function assertSafePackageSegments(value, label, code) {
  const raw = String(value);
  const fail = (why) => {
    throw new WxBuildError(`${label}: invalid package-relative path "${raw}" (${why})`, code);
  };
  if (!raw || raw.includes('\0')) fail('must be a non-empty relative path without NUL');
  const slashed = toPosix(raw);
  if (slashed.startsWith('/')) fail('POSIX absolute prefix is rejected; use a package-relative path without a leading "/"');
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(slashed)) fail('drive-letter or URI-scheme prefix is rejected');
  const posix = slashed.replace(/^\.\//, '');
  if (!posix) fail('must be a non-empty relative path');
  for (const seg of posix.split('/')) {
    if (seg === '') fail('empty path segment (leading, double, or trailing "/")');
    if (seg === '.' || seg === '..') fail('".." and "." segments are rejected');
    if (/[\x00-\x1f\x7f]/.test(seg) || /[<>:"|?*]/.test(seg)) fail('segment contains illegal characters');
    if (seg.endsWith(' ') || seg.endsWith('.')) fail('segment has a trailing space or dot');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(seg.split('.')[0])) fail('segment is a Windows reserved device name');
  }
  return posix;
}

// R3 P2-1：资产目标路径必须与构建生成的包条目互斥（game.json /
// project.config.json / game.js / wx-build.marker.json / games/** /
// shared/**），否则拷入资产会静默覆盖启动器/清单/分包 AIR1 仍报 PASS；
// 校验在 plan 阶段（assertSafeOutDir/clean 之前），copy 与 declared-only
// 两模式共用。
function assertSafePackageRelPath(value, label, code) {
  const raw = String(value);
  const posix = assertSafePackageSegments(value, label, code);
  const lower = posix.toLowerCase();
  if (
    lower === WX_BUILD_MARKER_FILE.toLowerCase()
    || WX_BUILD_KNOWN_GENERATED.some((name) => name.toLowerCase() === lower)
    || lower.startsWith('games/')
    || lower === 'shared'
    || lower.startsWith('shared/')
  ) {
    throw new WxBuildError(`${label}: invalid package-relative path "${raw}" (destination collides with a generated package entry (game.json / project.config.json / game.js / wx-build.marker.json / games/** / shared/**))`, code);
  }
  return posix;
}

export function validateWasmUrl(wasmUrl) {
  if (wasmUrl === undefined || wasmUrl === null || wasmUrl === '') return null;
  if (typeof wasmUrl !== 'string') {
    throw new WxBuildError(`options.wasmUrl must be a string package path ending in .wasm or .wasm.br, got "${String(wasmUrl)}"`, 'WX_BUILD_INVALID_WASM_URL');
  }
  const clean = assertSafePackageRelPath(wasmUrl, 'options.wasmUrl', 'WX_BUILD_INVALID_WASM_URL');
  if (!WASM_URL_RE.test(clean)) {
    throw new WxBuildError(`options.wasmUrl must be a package path ending in .wasm or .wasm.br, got "${wasmUrl}"`, 'WX_BUILD_INVALID_WASM_URL');
  }
  return clean;
}

export function validateFontPath(fontPath) {
  if (fontPath === undefined || fontPath === null || fontPath === '') return null;
  if (typeof fontPath !== 'string') {
    throw new WxBuildError(`options.fontPath must be a string package path, got "${String(fontPath)}"`, 'WX_BUILD_INVALID_FONT_PATH');
  }
  return assertSafePackageRelPath(fontPath, 'options.fontPath', 'WX_BUILD_INVALID_FONT_PATH');
}

// M482：分包字体目标路径（docs/07 §7.1）只接受受控形态：
// games/<id>/fonts/<name>.ttf，其中 <id> 必须是本次构建已声明的分包
// gameId（区分大小写的精确匹配），<name> 必须匹配
// [A-Za-z0-9][A-Za-z0-9._-]*.ttf（小写 .ttf、无空格/额外目录、无前导符号）。
// 段级安全守卫复用 assertSafePackageSegments（拒 '.'/'..'/空段/控制字符/
// 非法字符/尾随空格或点/Windows 保留设备名/前导 '/' 或盘符 scheme）；这是
// 分包资产，因此不套用主包 --font-out 的 games/** 保留拒绝，但形态本身与
// 唯一 dest 校验仍排除 package.bin / game.js 等生成条目。校验在 planWxBuild
// 写盘/clean 之前执行，非法值不创建输出目录也不触碰旧产物。
export function validateSubpackageFontPath(subpackageFontPath, subpackageIds) {
  if (subpackageFontPath === undefined || subpackageFontPath === null) return null;
  const label = 'options.subpackageFontPath (--subpackage-font)';
  if (typeof subpackageFontPath !== 'string') {
    throw new WxBuildError(`${label} must be a string package path, got "${String(subpackageFontPath)}"`, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH');
  }
  const raw = subpackageFontPath;
  const fail = (why) => {
    throw new WxBuildError(`${label}: invalid subpackage font path "${raw}" (${why})`, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH');
  };
  if (!raw || raw.includes('\0')) fail('must be a non-empty relative path without NUL');
  const posix = assertSafePackageSegments(raw, label, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH');
  const segs = posix.split('/');
  if (segs.length !== 4 || segs[0] !== 'games' || segs[2] !== 'fonts') {
    fail('only games/<id>/fonts/<name>.ttf is accepted (docs/07 §7.1 subpackage font layout)');
  }
  const gameId = segs[1];
  const ids = Array.isArray(subpackageIds) ? subpackageIds.map((id) => String(id)) : [];
  if (!ids.includes(gameId)) {
    fail(`subpackage id "${gameId}" is not a declared subpackage (declared: ${ids.length > 0 ? ids.join(', ') : 'none'})`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.ttf$/.test(segs[3])) {
    fail('file name must match [A-Za-z0-9][A-Za-z0-9._-]*.ttf (lowercase .ttf, no spaces, no extra directories)');
  }
  return posix;
}

// M482：分包生成式字体变体校验（当前仅 PROBE_FONT_VARIANTS：minimal）。
export function validateSubpackageProbeFontOption(probeFont) {
  if (probeFont === undefined || probeFont === null) return null;
  if (typeof probeFont !== 'string' || !PROBE_FONT_VARIANTS.includes(probeFont)) {
    throw new WxBuildError(
      `options.subpackageProbeFont (--subpackage-probe-font) must be one of: ${PROBE_FONT_VARIANTS.join(', ')}; got "${String(probeFont)}"`,
      'WX_BUILD_INVALID_SUBPACKAGE_PROBE_FONT',
    );
  }
  return probeFont;
}

// M478：生成式探针字体开关。undefined/null（及 CLI 未传 --probe-font）即默认
// 关闭（返回 null，既有 --font 路径不变）；否则必须是 PROBE_FONT_VARIANTS 之一。
export function validateProbeFontOption(probeFont) {
  if (probeFont === undefined || probeFont === null) return null;
  if (typeof probeFont !== 'string' || !PROBE_FONT_VARIANTS.includes(probeFont)) {
    throw new WxBuildError(
      `options.probeFont (--probe-font) must be one of: ${PROBE_FONT_VARIANTS.join(', ')}; got "${String(probeFont)}"`,
      'WX_BUILD_INVALID_PROBE_FONT',
    );
  }
  return probeFont;
}

function loadHostAssetBytes(hostPath, cwdAbs, label) {
  const abs = path.resolve(cwdAbs, String(hostPath));
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch (e) {
    throw new WxBuildError(`${label}: asset not found: ${abs} (${e && e.message ? e.message : String(e)})`, 'WX_BUILD_ASSET_NOT_FOUND');
  }
  if (!stat.isFile()) throw new WxBuildError(`${label}: asset is not a file: ${abs}`, 'WX_BUILD_ASSET_NOT_FOUND');
  return { abs, bytes: fs.readFileSync(abs) };
}

function resolvePackageDest(explicitDest, fallbackBase, label, code) {
  if (explicitDest === undefined || explicitDest === null || explicitDest === '') return fallbackBase;
  return assertSafePackageRelPath(explicitDest, label, code);
}

// M482：--subpackage-font 解析（plan 阶段）。目标路径必须通过受控形态守卫
// （games/<id>/fonts/<name>.ttf 且 <id> 已声明）；字节来源恰好是
// --subpackage-font-source（宿主文件拷入）或 --subpackage-probe-font minimal
// （构建期纯 JS 生成）之一。两者都没有/同时给出/来源缺路径都在写盘与
// clean 之前 fail-closed，非法输入不创建输出目录、旧产物原样保留。
// 与主包 --font/--font-out 不同，这里不提供 declared-only 预置模式：
// games/ 是 build-wx 的已知生成目录（WX_BUILD_KNOWN_GENERATED），每次重建都会
// 被 clean；要求显式来源可避免预置文件被静默删除且 copiedAssets 永远有来源。
function resolveSubpackageFontAsset(options, templates, cwdAbs) {
  const hasPath = options.subpackageFontPath !== undefined && options.subpackageFontPath !== null;
  const hasSource = options.subpackageFontSource !== undefined && options.subpackageFontSource !== null;
  const hasProbe = options.subpackageProbeFont !== undefined && options.subpackageProbeFont !== null;
  if (!hasPath && !hasSource && !hasProbe) return null;
  if (!hasPath) {
    const which = hasSource
      ? 'options.subpackageFontSource (--subpackage-font-source)'
      : 'options.subpackageProbeFont (--subpackage-probe-font)';
    throw new WxBuildError(
      `${which} requires options.subpackageFontPath (--subpackage-font <games/<id>/fonts/<name>.ttf>)`,
      'WX_BUILD_INVALID_SUBPACKAGE_FONT_SOURCE',
    );
  }
  const gameIds = templates.map((t) => t.gameId);
  const dest = validateSubpackageFontPath(options.subpackageFontPath, gameIds);
  const gameId = dest.split('/')[1];
  if (hasSource && hasProbe) {
    throw new WxBuildError(
      'options.subpackageFontSource (--subpackage-font-source) cannot be combined with options.subpackageProbeFont (--subpackage-probe-font); use exactly one font source',
      'WX_BUILD_INVALID_SUBPACKAGE_FONT_CONFLICT',
    );
  }
  if (!hasSource && !hasProbe) {
    throw new WxBuildError(
      `options.subpackageFontPath (--subpackage-font) "${dest}" requires options.subpackageFontSource (--subpackage-font-source <host.ttf>) or options.subpackageProbeFont (--subpackage-probe-font ${PROBE_FONT_VARIANTS.join('/')})`,
      'WX_BUILD_INVALID_SUBPACKAGE_FONT_SOURCE',
    );
  }
  if (hasSource) {
    if (typeof options.subpackageFontSource !== 'string' || !options.subpackageFontSource.trim()) {
      throw new WxBuildError(
        'options.subpackageFontSource (--subpackage-font-source) must be a non-empty host path',
        'WX_BUILD_INVALID_SUBPACKAGE_FONT_SOURCE',
      );
    }
    const { abs, bytes } = loadHostAssetBytes(options.subpackageFontSource, cwdAbs, 'options.subpackageFontSource (--subpackage-font-source)');
    return { gameId, dest, sourcePath: abs, generated: null, bytes };
  }
  const variant = validateSubpackageProbeFontOption(options.subpackageProbeFont);
  return { gameId, dest, sourcePath: null, generated: variant, bytes: buildProbeFont(variant) };
}

export function launcherGameJs(plan) {
  // 小游戏主包启动器（纯 IIFE，无 App()）：触发 wx.loadSubpackage；
  // 分包根 game.js 由宿主在加载成功时自动执行，成功回调里跑最小 L3 探针：
  // 经 wx.getFileSystemManager().readFileSync 读分包 AIR1 package.bin，
  // 以与 src/ir/container.mjs openContainer 一致的布局（28B 头 + 20B 目录
  // 项）验 sections/bytes，再按冻结区段表（docs/07 §9.2，SEC_STRINGS=0x0002
  // elementStride=0）校验字符串池（池头 stringCount 与目录 elementCount
  // 一致 ⇔ ir-wx/air1-pool-view 口径），并尽力触达 WXWebAssembly.instantiate
  // （仅当构建时宿主 wasm 已拷入包内对应 plan.wasmUrls；M425 支持 2 份 wasm，
  // 逐份按包内路径探针，单 --wasm 语义与 M288 相同）/
  // wx.loadFont（仅当 options.fontSource 字体已拷入包内对应 plan.fontPath，
  // R2 P2-3：无字体资产时只打 skipped 行，绝不凭空路径触发模拟器 ENOENT
  // error 行）/2D canvas 能力，各打一行结构化日志。探针纯同步、零依赖、绝不抛错中断
  // 启动器（能力缺失/读取失败都只记日志），且只用 ES5 语法以兼容模拟器
  // 编译（仓库文件零 node: 导入、零 eval/Function，check-wx-sources 门）。
  // 零/单文件 vm 沙箱（仅 console/module/exports/wx）可直接执行本脚本；
  // Node 侧等价逻辑在 src/platform/wx/wx-entry.mjs runL3Probe（L1 可测）。
  const names = (plan && plan.templates ? plan.templates : []).map((t) => t.gameId);
  const rawWasmUrls = [];
  if (plan && Array.isArray(plan.wasmUrls)) {
    for (const u of plan.wasmUrls) rawWasmUrls.push(u);
  } else if (plan && plan.wasmUrl) {
    rawWasmUrls.push(plan.wasmUrl);
  }
  if (plan && plan.wasmUrl && rawWasmUrls.length === 0) rawWasmUrls.push(plan.wasmUrl);
  const wasmUrls = rawWasmUrls.map((u) => {
    if (typeof u !== 'string' || !WASM_URL_RE.test(u)) {
      throw new WxBuildError(`launcher: wasmUrl must be a package path ending in .wasm or .wasm.br, got "${String(u)}"`, 'WX_BUILD_INVALID_WASM_URL');
    }
    return u;
  });
  const fontPath = plan && typeof plan.fontPath === 'string' && plan.fontPath ? plan.fontPath : null;
  if (plan && plan.fontPath && !fontPath) {
    throw new WxBuildError(`launcher: fontPath must be a non-empty package path, got "${String(plan.fontPath)}"`, 'WX_BUILD_INVALID_FONT_PATH');
  }
  const roots = {};
  for (const t of (plan && plan.templates ? plan.templates : [])) {
    roots[t.gameId] = `games/${t.gameId}`;
  }
  // M482: subpackage font assets (docs/07 §7.1). One font per declared
  // subpackage in the controlled games/<id>/fonts/<name>.ttf shape; the
  // launcher only calls wx.loadFont(subpackage path) inside the matching
  // loadSubpackage success callback. Absent -> no extra launcher lines so the
  // existing M288/M425/M437/M444/M459/M468/M478 launcher output is unchanged.
  const subpackageFonts = {};
  if (plan && plan.subpackageFont !== undefined && plan.subpackageFont !== null) {
    const sf = plan.subpackageFont;
    const sfDest = sf && typeof sf.dest === 'string' ? sf.dest : null;
    const sfGameId = sf && typeof sf.gameId === 'string' ? sf.gameId : null;
    if (!sfDest || !sfGameId) {
      throw new WxBuildError(`launcher: subpackageFont must carry a package dest and game id, got ${JSON.stringify(sf)}`, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH');
    }
    const cleanDest = validateSubpackageFontPath(sfDest, names);
    if (!cleanDest || cleanDest.split('/')[1] !== sfGameId) {
      throw new WxBuildError(`launcher: subpackageFont gameId "${sfGameId}" does not match package path "${sfDest}"`, 'WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH');
    }
    subpackageFonts[sfGameId] = cleanDest;
  }
  const hasSubpackageFonts = Object.keys(subpackageFonts).length > 0;
  // M437：带引擎 bundle 时主包 launcher 先 require 共享引擎并完成 boot 预热，
  // 成功后才触发 loadSubpackage；无 bundle 时保持 M288 探针-only 启动器不变。
  // 真实 wx 宿主 game.js 是 CommonJS（require 可用），boot/require/export 失败
  // 一律 fail-closed；仅在无 require 的非 CommonJS 宿主（M425 launcher vm 沙箱
  // 形态）退化为旧探针路径并只记 skipped 行，绝不输出 ok。
  const hasEngineBundle = Boolean(plan && plan.engineBundle);
  const engineDest = plan && plan.engineBundle && typeof plan.engineBundle.dest === 'string'
    ? plan.engineBundle.dest
    : WX_BUILD_ENGINE_BUNDLE_PATH;
  const engineRequirePath = engineDest.startsWith('./') ? engineDest : `./${engineDest}`;
  const subpackageLoadLines = (pad, withMountProbe, withSubpackageFontProbe) => [
    `${pad}if (wxApi && typeof wxApi.loadSubpackage === 'function') {`,
    `${pad}  SUBPACKAGES.forEach(function (name) {`,
    `${pad}    wxApi.loadSubpackage({`,
    `${pad}      name: name,`,
    `${pad}      success: function () {`,
    `${pad}        console.log('[audit-wx-build] subpackage loaded: ' + name);`,
    ...(withMountProbe ? [`${pad}        runMountProbe(name);`] : []),
    `${pad}        runProbe(name);`,
    ...(withSubpackageFontProbe ? [`${pad}        probeSubpackageFont(name);`] : []),
    `${pad}      },`,
    `${pad}      fail: function (error) {`,
    `${pad}        console.error('[audit-wx-build] subpackage load failed: ' + name, error);`,
    `${pad}      }`,
    `${pad}    });`,
    `${pad}  });`,
    `${pad}} else {`,
    `${pad}  console.log('[audit-wx-build] launcher: wx.loadSubpackage unavailable in this host');`,
    `${pad}}`,
  ];
  const engineRuntimeLines = hasEngineBundle ? [
    '  function startSubpackages() {',
    ...subpackageLoadLines('    ', true, hasSubpackageFonts),
    '  }',
    '  function engineNow() {',
    "    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {",
    '      return performance.now();',
    '    }',
    '    return Date.now();',
    '  }',
    '  function engineErrorMessage(err) {',
    "    return err && err.message ? err.message : String(err);",
    '  }',
    '  function engineLog(line) {',
    '    var text = String(line);',
    "    if (text.indexOf(ENGINE_LOG_PREFIX + ' boot prewarm ok') === 0) {",
    '      console.log(text);',
    '    } else {',
    "      if (text.indexOf(ENGINE_LOG_PREFIX + ' boot prewarm failed') === 0) {",
    '        ENGINE_FAILURE_LOGGED = true;',
    '      }',
    "      if (typeof console !== 'undefined' && console && typeof console.error === 'function') {",
    '        console.error(text);',
    '      } else {',
    '        console.log(text);',
    '      }',
    '    }',
    '  }',
    '  function engineFailLog(code, message) {',
    "    var text = String(message === undefined || message === null ? 'unknown error' : message).replace(/\\s+/g, ' ');",
    "    var line = ENGINE_LOG_PREFIX + ' boot prewarm failed code=' + String(code || 'WX_ENGINE_BOOT_FAILED') + ' message=' + text;",
    "    if (typeof console !== 'undefined' && console && typeof console.error === 'function') {",
    '      console.error(line);',
    '    } else {',
    '      console.log(line);',
    '    }',
    '  }',
    '  // M468: L3 mount probe. Only runs when the engine bundle exposes the',
    '  // M454 mountPipeline.createWxMountPipeline and M431 withMountTiming exports',
    '  // and the subpackage AIR1 package carries SEC_TEMPLATES template data.',
    '  // Legacy stub bundles / old minimal AIR1 packages keep the previous launcher',
    '  // output unchanged (silent skip, never a forged ok line).',
    '  function mountProbeFail(name, code, message) {',
    "    var text = String(message === undefined || message === null ? 'unknown error' : message).replace(/\\s+/g, ' ');",
    "    var line = ENGINE_LOG_PREFIX + ' mount failed game=' + String(name) + ' code=' + String(code || 'WX_ENGINE_MOUNT_PROBE_FAILED') + ' stage=null message=' + JSON.stringify(text);",
    "    if (typeof console !== 'undefined' && console) {",
    "      if (typeof console.error === 'function') {",
    '        console.error(line);',
    '        return;',
    '      }',
    "      if (typeof console.log === 'function') {",
    '        console.log(line);',
    '      }',
    '    }',
    '  }',
    '  function resolveMountEngineApi() {',
    '    var engine = ENGINE_MODULE;',
    "    if (!engine || (typeof engine !== 'object' && typeof engine !== 'function')) return null;",
    '    var createFn = null;',
    '    var timingFn = null;',
    '    try {',
    '      var namespace = engine.mountPipeline;',
    "      if (namespace && (typeof namespace === 'object' || typeof namespace === 'function') && typeof namespace.createWxMountPipeline === 'function') {",
    '        createFn = namespace.createWxMountPipeline;',
    "      } else if (typeof engine.createWxMountPipeline === 'function') {",
    '        createFn = engine.createWxMountPipeline;',
    '      }',
    "      if (typeof engine.withMountTiming === 'function') timingFn = engine.withMountTiming;",
    '    } catch (apiError) {',
    '      return { error: engineErrorMessage(apiError) };',
    '    }',
    '    if (!createFn || !timingFn) return null;',
    '    return { create: createFn, timing: timingFn, error: null };',
    '  }',
    '  function readMountPackage(name) {',
    "    var path = ROOTS[name] + '/package.bin';",
    "    if (!wxApi || typeof wxApi.getFileSystemManager !== 'function') {",
    "      return { status: 'failed', code: 'WX_ENGINE_MOUNT_PROBE_BUNDLE_UNAVAILABLE', message: 'wx.getFileSystemManager is unavailable to read ' + path };",
    '    }',
    '    var fsm;',
    '    try {',
    '      fsm = wxApi.getFileSystemManager();',
    '    } catch (fsmError) {',
    "      return { status: 'failed', code: 'WX_ENGINE_MOUNT_PROBE_BUNDLE_UNAVAILABLE', message: 'wx.getFileSystemManager() threw: ' + engineErrorMessage(fsmError) };",
    '    }',
    "    if (!fsm || typeof fsm.readFileSync !== 'function') {",
    "      return { status: 'failed', code: 'WX_ENGINE_MOUNT_PROBE_BUNDLE_UNAVAILABLE', message: 'file system manager does not expose readFileSync for ' + path };",
    '    }',
    '    var raw;',
    '    try {',
    '      raw = fsm.readFileSync(path);',
    '    } catch (readError) {',
    "      return { status: 'failed', code: 'WX_ENGINE_MOUNT_PROBE_BUNDLE_UNAVAILABLE', message: 'reading ' + path + ' failed: ' + engineErrorMessage(readError) };",
    '    }',
    '    var bytes;',
    '    if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);',
    "    else if (raw && typeof raw.byteLength === 'number') bytes = new Uint8Array(raw.buffer || raw, raw.byteOffset || 0, raw.byteLength);",
    '    else bytes = raw;',
    "    if (!bytes || !(bytes instanceof Uint8Array) || bytes.byteLength < 28) {",
    "      return { status: 'failed', code: 'WX_ENGINE_MOUNT_PROBE_BUNDLE_INVALID', message: 'package.bin for ' + name + ' is not a valid AIR1 container (bytes=' + (bytes ? bytes.byteLength : 0) + ')' };",
    '    }',
    '    if (bytes[0] !== 0x41 || bytes[1] !== 0x49 || bytes[2] !== 0x52 || bytes[3] !== 0x31) {',
    "      return { status: 'failed', code: 'WX_ENGINE_MOUNT_PROBE_BUNDLE_INVALID', message: 'package.bin for ' + name + ' has a non-AIR1 magic' };",
    '    }',
    '    var sectionCount = u16(bytes, 24);',
    '    var templateCount = 0;',
    '    for (var i = 0; i < sectionCount; i += 1) {',
    '      var dir = 28 + i * 20;',
    '      if (dir + 20 > bytes.byteLength) {',
    "        return { status: 'failed', code: 'WX_ENGINE_MOUNT_PROBE_BUNDLE_INVALID', message: 'package.bin for ' + name + ' has a truncated section directory' };",
    '      }',
    '      if (u16(bytes, dir) === 3) templateCount = u32(bytes, dir + 8);',
    '    }',
    '    if (templateCount <= 0) {',
    "      return { status: 'skipped', code: null, message: 'legacy package shape without SEC_TEMPLATES' };",
    '    }',
    "    return { status: 'ok', code: null, message: null, bytes: bytes, templateCount: templateCount };",
    '  }',
    '  function runMountProbe(name) {',
    '    var pipeline = null;',
    '    try {',
    '      if (!ENGINE_MODULE) return;',
    '      var api = resolveMountEngineApi();',
    '      if (api === null) return;',
    '      if (api.error) {',
    "        mountProbeFail(name, 'WX_ENGINE_MOUNT_PROBE_API_UNAVAILABLE', 'reading engine mount API threw: ' + api.error);",
    '        return;',
    '      }',
    '      var pkg = readMountPackage(name);',
    "      if (pkg.status === 'skipped') return;",
    "      if (pkg.status !== 'ok') {",
    '        mountProbeFail(name, pkg.code, pkg.message);',
    '        return;',
    '      }',
    '      var kernelExports = ENGINE_BOOT_RESULT && ENGINE_BOOT_RESULT.layoutExports ? ENGINE_BOOT_RESULT.layoutExports : null;',
    '      if (!kernelExports) {',
    "        mountProbeFail(name, 'WX_ENGINE_MOUNT_PROBE_KERNEL_UNAVAILABLE', 'boot prewarm did not expose layoutExports for the mount probe');",
    '        return;',
    '      }',
    "      if (!wxApi || typeof wxApi.createCanvas !== 'function') {",
    "        mountProbeFail(name, 'WX_ENGINE_MOUNT_PROBE_CANVAS_UNAVAILABLE', 'wx.createCanvas is unavailable in this host');",
    '        return;',
    '      }',
    '      var canvas;',
    '      try {',
    '        canvas = wxApi.createCanvas();',
    '      } catch (canvasError) {',
    "        mountProbeFail(name, 'WX_ENGINE_MOUNT_PROBE_CANVAS_UNAVAILABLE', 'wx.createCanvas() threw: ' + engineErrorMessage(canvasError));",
    '        return;',
    '      }',
    "      var entries = [{ template: 'air1T0', key: 'mount-probe-0', x: 0, y: 0 }];",
    '      try {',
    '        pipeline = api.create.call(ENGINE_MODULE, { gameId: name, canvas: canvas, bundle: pkg.bytes, kernelExports: kernelExports });',
    '      } catch (createError) {',
    "        mountProbeFail(name, createError && typeof createError.code === 'string' ? createError.code : 'WX_ENGINE_MOUNT_PROBE_PIPELINE_FAILED', 'mount pipeline create failed: ' + engineErrorMessage(createError));",
    '        return;',
    '      }',
    "      if (!pipeline || typeof pipeline !== 'object' || typeof pipeline.mount !== 'function' || !pipeline.renderer || typeof pipeline.renderer.renderFrame !== 'function') {",
    "        if (pipeline && typeof pipeline.dispose === 'function') { try { pipeline.dispose(); } catch (disposeError) {} }",
    "        mountProbeFail(name, 'WX_ENGINE_MOUNT_PROBE_PIPELINE_INVALID', 'createWxMountPipeline returned an invalid pipeline (mount()/renderer.renderFrame missing)');",
    '        return;',
    '      }',
    '      var capturedError = null;',
    '      var outcome = null;',
    '      var timingThrown = null;',
    '      try {',
    '        outcome = api.timing.call(ENGINE_MODULE, {',
    '          gameId: name,',
    '          renderer: pipeline.renderer,',
    '          log: function () {},',
    '          mount: function (timer) {',
    '            try {',
    '              var mounted = pipeline.mount(entries);',
    "              if (mounted && mounted.stats && typeof mounted.stats.boxes === 'number' && isFinite(mounted.stats.boxes) && mounted.stats.boxes >= 0 && Math.floor(mounted.stats.boxes) === mounted.stats.boxes) {",
    "                timer.setMetric('boxes', mounted.stats.boxes);",
    '              }',
    '              return pipeline;',
    '            } catch (mountError) {',
    '              capturedError = mountError;',
    '              throw mountError;',
    '            }',
    '          }',
    '        });',
    '      } catch (timingError) {',
    '        timingThrown = timingError;',
    '      }',
    '      if (timingThrown) {',
    "        mountProbeFail(name, timingThrown && typeof timingThrown.code === 'string' ? timingThrown.code : 'WX_ENGINE_MOUNT_PROBE_TIMING_FAILED', 'withMountTiming threw: ' + engineErrorMessage(timingThrown));",
    "      } else if (outcome && outcome.ok === true && outcome.status === 'ok' && outcome.record && typeof outcome.logLine === 'string') {",
    '        var record = outcome.record;',
    '        var logLine = outcome.logLine;',
    "        var prefix = ENGINE_LOG_PREFIX + ' mount game=' + name + ' ';",
    "        var frameOk = typeof record.frameMs === 'number' && isFinite(record.frameMs) && record.frameMs >= 0 && record.frameMsStatus === 'measured' && record.frameMsMeasured === true && record.renderer === 'wired';",
    "        var syncOk = typeof record.syncMs === 'number' && isFinite(record.syncMs) && record.syncMs >= 0;",
    "        if (record.ok === true && record.status === 'ok' && record.gameId === name && frameOk && syncOk && logLine.indexOf(prefix) === 0 && logLine.indexOf(' frameMs=') >= 0 && logLine.indexOf(' frameMs=null ') < 0 && logLine.indexOf(' frameMsStatus=measured ') >= 0) {",
    "          if (typeof console !== 'undefined' && console && typeof console.log === 'function') {",
    '            console.log(logLine);',
    '          } else {',
    "            mountProbeFail(name, 'WX_ENGINE_MOUNT_PROBE_LOG_FAILED', 'console.log unavailable to emit the mount timing line');",
    '          }',
    '        } else {',
    "          mountProbeFail(name, 'WX_ENGINE_MOUNT_PROBE_INVALID_TIMING_RESULT', 'withMountTiming returned an inconsistent mount result (frameMs must be measured by renderer.renderFrame)');",
    '        }',
    "      } else if (outcome && outcome.ok === false && outcome.status === 'failed' && outcome.error && typeof outcome.error.code === 'string') {",
    "        if (capturedError && typeof capturedError.code === 'string') {",
    "          mountProbeFail(name, capturedError.code, 'mount pipeline failed: ' + engineErrorMessage(capturedError));",
    '        } else {',
    "          mountProbeFail(name, outcome.error.code, typeof outcome.error.message === 'string' ? outcome.error.message : 'withMountTiming failed');",
    '        }',
    "      } else if (capturedError && typeof capturedError.code === 'string') {",
    "        mountProbeFail(name, capturedError.code, 'mount pipeline failed: ' + engineErrorMessage(capturedError));",
    '      } else {',
    "        mountProbeFail(name, 'WX_ENGINE_MOUNT_PROBE_INVALID_TIMING_RESULT', 'withMountTiming returned an unrecognized outcome');",
    '      }',
    '    } catch (probeError) {',
    "      mountProbeFail(name, 'WX_ENGINE_MOUNT_PROBE_FAILED', engineErrorMessage(probeError));",
    '    }',
    "    if (pipeline && typeof pipeline.dispose === 'function') {",
    "      try { pipeline.dispose(); } catch (disposeError) {}",
    '    }',
    '  }',
    '  function startEngineBoot() {',
    '    var moduleLoadStartMs = engineNow();',
    "    if (typeof require !== 'function') {",
    "      console.log(ENGINE_LOG_PREFIX + ' boot prewarm skipped: require unavailable in this host');",
    '      startSubpackages();',
    '      return;',
    '    }',
    '    var engine;',
    '    try {',
    `      engine = require(${JSON.stringify(engineRequirePath)});`,
    '    } catch (loadError) {',
    "      engineFailLog('WX_ENGINE_BUNDLE_LOAD_FAILED', engineErrorMessage(loadError));",
    '      return;',
    '    }',
    "    if (!engine || (typeof engine !== 'object' && typeof engine !== 'function')) {",
    "      engineFailLog('WX_ENGINE_BUNDLE_INVALID', ENGINE_BUNDLE_PATH + ' module exports is not an object');",
    '      return;',
    '    }',
    "    var bootFn = typeof engine.bootWxAuditEngine === 'function' ? engine.bootWxAuditEngine : (typeof engine.bootAuditEngine === 'function' ? engine.bootAuditEngine : null);",
    '    if (!bootFn) {',
    "      engineFailLog('WX_ENGINE_BOOT_EXPORT_MISSING', ENGINE_BUNDLE_PATH + ' does not export bootWxAuditEngine or bootAuditEngine');",
    '      return;',
    '    }',
    '    ENGINE_MODULE = engine;',
    '    var onBootOk = function (result) {',
    '      if (result && result.ok === true) {',
    '        ENGINE_BOOT_RESULT = result;',
    '        startSubpackages();',
    '        return;',
    '      }',
    "      engineFailLog('WX_ENGINE_BOOT_INVALID_RESULT', 'boot prewarm resolved without ok=true');",
    '    };',
    '    var onBootFail = function (bootError) {',
    '      if (ENGINE_FAILURE_LOGGED) {',
    '        return;',
    '      }',
    "      engineFailLog(bootError && (bootError.code || bootError.errCode) ? (bootError.code || bootError.errCode) : 'WX_ENGINE_BOOT_FAILED', engineErrorMessage(bootError));",
    '    };',
    '    var result;',
    '    try {',
    '      result = bootFn({ log: engineLog, moduleLoadStartMs: moduleLoadStartMs });',
    '    } catch (bootError) {',
    '      onBootFail(bootError);',
    '      return;',
    '    }',
    "    if (result && typeof result.then === 'function') {",
    '      result.then(onBootOk, onBootFail);',
    '      return;',
    '    }',
    '    onBootOk(result);',
    '  }',
    '  startEngineBoot();',
  ] : [];
  // M482: subpackage font probe function is emitted only when a subpackage
  // font asset is configured; it reads SUBPACKAGE_FONTS[name] and is invoked
  // at the end of the matching loadSubpackage success callback (never on
  // fail, never before the subpackage loaded). Log lines use the distinct
  // "probe subpackage loadFont ..." shape so the main-package
  // "probe loadFont family=<family>" line/regex stays untouched.
  const subpackageFontProbeLines = hasSubpackageFonts ? [
    '  function probeSubpackageFont(name) {',
    '    try {',
    '      var fontPath = SUBPACKAGE_FONTS[name];',
    '      if (!fontPath) return;',
    "      if (!wxApi || typeof wxApi.loadFont !== 'function') {",
    "        probeLog('probe subpackage loadFont unavailable: ' + name + ' path=' + fontPath);",
    '        return;',
    '      }',
    '      var family = wxApi.loadFont(fontPath);',
    "      probeLog('probe subpackage loadFont family=' + (typeof family === 'string' && family ? family : (family === null ? 'null' : String(family))) + ' path=' + fontPath + ' name=' + name);",
    '    } catch (e) {',
    "      probeLog('probe subpackage loadFont error: ' + name + ' ' + (e && e.message ? e.message : String(e)));",
    '    }',
    '  }',
  ] : [];
  return [
    '(function () {',
    "  'use strict';",
    '  // audit wx-build launcher (generated). Evidence: L1-static-file-bytes-only;',
    '  // the in-launcher probe below prints [audit-wx-build] lines for L3',
    '  // simulator review only; none of its lines claim L3/L4 pass by themselves.',
    ...(hasEngineBundle ? [
      '  // M437: engine bundle present -> require shared/audit-engine.js and run the',
      '  // engine-level zero-template boot prewarm before loading any subpackage.',
    ] : []),
    `  var SUBPACKAGES = ${JSON.stringify(names)};`,
    `  var ROOTS = ${JSON.stringify(roots)};`,
    `  var WASM_URLS = ${JSON.stringify(wasmUrls)};`,
    `  var FONT_PATH = ${JSON.stringify(fontPath)};`,
    ...(hasSubpackageFonts ? [`  var SUBPACKAGE_FONTS = ${JSON.stringify(subpackageFonts)};`] : []),
    ...(hasEngineBundle ? [
      `  var ENGINE_BUNDLE_PATH = ${JSON.stringify(engineRequirePath)};`,
      "  var ENGINE_LOG_PREFIX = '[audit-wx-engine]';",
      '  var ENGINE_FAILURE_LOGGED = false;',
      '  var ENGINE_MODULE = null;',
      '  var ENGINE_BOOT_RESULT = null;',
    ] : []),
    "  var wxApi = (typeof wx !== 'undefined' && wx) ? wx : null;",
    '  function probeLog(msg) {',
    "    console.log('[audit-wx-build] ' + msg);",
    '  }',
    '  function u16(b, o) { return b[o] | (b[o + 1] << 8); }',
    '  function u32(b, o) {',
    '    return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;',
    '  }',
    '  function probeAir1(name) {',
    '    var path = ROOTS[name] + \'/package.bin\';',
    '    try {',
    '      var fsm = wxApi.getFileSystemManager ? wxApi.getFileSystemManager() : null;',
    "      if (!fsm || typeof fsm.readFileSync !== 'function') {",
    "        probeLog('probe air1 unavailable: ' + name + ' (readFileSync)');",
    '        return;',
    '      }',
    '      var raw = fsm.readFileSync(path);',
    '      var bytes;',
    '      if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);',
    '      else if (raw && typeof raw.byteLength === \'number\') bytes = new Uint8Array(raw.buffer || raw, raw.byteOffset || 0, raw.byteLength);',
    '      else bytes = raw;',
    "      if (!bytes || !(bytes instanceof Uint8Array) || bytes.byteLength < 28) {",
    "        probeLog('probe air1 invalid: ' + name + ' bytes=' + (bytes ? bytes.byteLength : 0));",
    '        return;',
    '      }',
    "      var magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);",
    "      if (magic !== 'AIR1') {",
    "        probeLog('probe air1 invalid: ' + name + ' magic=' + magic + ' bytes=' + bytes.byteLength);",
    '        return;',
    '      }',
    '      var sectionCount = u16(bytes, 24);',
    '      var poolOk = false;',
    '      var poolCount = -1;',
    '      for (var i = 0; i < sectionCount; i += 1) {',
    '        var dir = 28 + i * 20;',
    '        var sectionType = u16(bytes, dir);',
    '        var offset = u32(bytes, dir + 12);',
    '        var length = u32(bytes, dir + 16);',
    '        if (sectionType === 2) {',
    '          var count = u32(bytes, dir + 8);',
    '          poolCount = count;',
    '          var head = bytes.subarray ? bytes.subarray(offset, offset + 12) : bytes.slice(offset, offset + 12);',
    '          if (head.length >= 12 && u32(bytes, offset) === count) poolOk = true;',
    '        }',
    '      }',
    "      probeLog('air1 sections=' + sectionCount + ' bytes=' + bytes.byteLength + ' pool=' + (poolOk ? 'ok' : 'none') + ' poolCount=' + poolCount + ' name=' + name);",
    '    } catch (e) {',
    "      probeLog('probe air1 error: ' + name + ' ' + (e && e.message ? e.message : String(e)));",
    '    }',
    '  }',
    '  function probeWasmUrl(clean) {',
    '    try {',
    '      var host = (typeof WXWebAssembly !== \'undefined\' && WXWebAssembly) ? WXWebAssembly : (typeof WebAssembly !== \'undefined\' ? WebAssembly : null);',
    "      if (!host || typeof host.instantiate !== 'function') {",
    "        probeLog('probe wasm unavailable: no instantiate host');",
    '        return;',
    '      }',
    '      var out = host.instantiate(clean, {});',
    '      var done = function (res) {',
    "        var inst = (res && res.instance) || res;",
    "        probeLog('probe wasm instantiate ok: ' + clean + ' exports=' + (inst && inst.exports ? Object.keys(inst.exports).join(',') : ''));",
    '      };',
    '      if (out && typeof out.then === \'function\') {',
    '        out.then(done, function (err) {',
    "          probeLog('probe wasm instantiate failed: ' + clean + ' ' + (err && err.message ? err.message : String(err)));",
    '        });',
    '      } else {',
    '        done(out);',
    '      }',
    '    } catch (e) {',
    "      probeLog('probe wasm error: ' + (e && e.message ? e.message : String(e)));",
    '    }',
    '  }',
    '  function probeWasm() {',
    '    try {',
    '      var host = (typeof WXWebAssembly !== \'undefined\' && WXWebAssembly) ? WXWebAssembly : (typeof WebAssembly !== \'undefined\' ? WebAssembly : null);',
    "      if (!host || typeof host.instantiate !== 'function') {",
    "        probeLog('probe wasm unavailable: no instantiate host');",
    '        return;',
    '      }',
    '      if (!WASM_URLS || WASM_URLS.length === 0) {',
    "        probeLog('probe wasm skipped: no wasm asset in package');",
    '        return;',
    '      }',
    '      for (var i = 0; i < WASM_URLS.length; i += 1) {',
    '        var clean = String(WASM_URLS[i]).replace(/^\\.\\//, \'\').replace(/^\\/+/, \'\');',
    '        probeWasmUrl(clean);',
    '      }',
    '    } catch (e) {',
    "      probeLog('probe wasm error: ' + (e && e.message ? e.message : String(e)));",
    '    }',
    '  }',
    '  function probeLoadFont() {',
    '    try {',
    "      if (!wxApi || typeof wxApi.loadFont !== 'function') {",
    "        probeLog('probe loadFont unavailable');",
    '        return;',
    '      }',
    '      if (!FONT_PATH) {',
    "        probeLog('probe loadFont skipped: no font asset in package');",
    '        return;',
    '      }',
    '      var family = wxApi.loadFont(FONT_PATH);',
    "      probeLog('probe loadFont family=' + (typeof family === 'string' && family ? family : (family === null ? 'null' : String(family))));",
    '    } catch (e) {',
    "      probeLog('probe loadFont error: ' + (e && e.message ? e.message : String(e)));",
    '    }',
    '  }',
    ...subpackageFontProbeLines,
    '  function probeCanvas2d() {',
    '    try {',
    "      if (!wxApi || typeof wxApi.createCanvas !== 'function') {",
    "        probeLog('probe canvas2d unavailable');",
    '        return;',
    '      }',
    '      var canvas = wxApi.createCanvas();',
    "      var ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;",
    '      var ok = !!(ctx && typeof ctx.measureText === \'function\');',
    "      probeLog('probe canvas2d ' + (ok ? 'ok' : 'unavailable') + ' measure=' + (ok ? ctx.measureText('Ag').width : -1));",
    '    } catch (e) {',
    "      probeLog('probe canvas2d error: ' + (e && e.message ? e.message : String(e)));",
    '    }',
    '  }',
    '  function runProbe(name) {',
    '    probeAir1(name);',
    '    probeWasm();',
    '    probeLoadFont();',
    '    probeCanvas2d();',
    '  }',
    ...engineRuntimeLines,
    ...(hasEngineBundle ? [] : subpackageLoadLines('  ', false, hasSubpackageFonts)),
    '})();',
    '',
  ].join('\n');
}

// M444：带 engine bundle 的子包 game.js 工厂除保持 M425 的惰性 require 与
// { gameId, engine } 形状外，还暴露带计时的 mount 入口：api.mount(mountFn, options)
// 与 api.createGame(gameOptions).mount(mountFn, options) 通过共享引擎 bundle 导出的
// M431 withMountTiming({ gameId, gen, clock, log, mount, compileTrace, renderer })
// 包裹游戏同步 mount，把 "[audit-wx-engine] mount game=<id> ... syncMs=<n> frameMs=... ..."
// 分段日志输出到 console（成功走 console.log、失败走 console.error）；M450 起
// 可选 renderer 透传 withMountTiming：成功调用 renderFrame 时 frameMs 为注入 clock
// 实测值、frameMsStatus=measured、renderer=wired；无 renderer 时 frameMs 仍为
// null/not-measured/not-wired。gameId 固定为该分包 id；缺失/异常 timing API、
// 非法 options、withMountTiming 抛错/返回非对象或 thenable、record 的 frameMs
// 状态自相矛盾（伪造 measured/not-measured）一律 fail-closed 返回
// { ok:false, status:'failed', ... } 并输出 "mount failed ..." 行，绝不伪造 ok 行、
// 不调用 mount 回调。工厂顶层仍不 require、不创建 canvas/GL/rAF。无 engine bundle
// 时 subpackageGameJs 输出与 M288/M425 完全一致。
function subpackageGameJs(gameId, hasEngineBundle) {
  const header = [
    "'use strict';",
    `// audit wx-build subpackage entry for ${gameId} (generated).`,
    '// Exports a factory; module top level must not create canvas/GL/rAF',
    '// (docs/07 §3.2: subpackage modules are cached and never unloaded).',
  ];
  if (!hasEngineBundle) {
    return [
      ...header,
      'module.exports = function startAuditWxSubpackage() {',
      `  return { gameId: ${JSON.stringify(gameId)} };`,
      '};',
      '',
    ].join('\n');
  }
  return `${[...header, `// M425: the shared engine bundle lives in the main package; requiring it
// lazily inside the factory shares one CommonJS engine module across subpackages.
// M444: timed mount entry: when the engine bundle exports withMountTiming (M431),
// the factory exposes mount(...)/createGame(...).mount(...) which wraps the game's
// synchronous mount callback with the subpackage gameId and emits the
// [audit-wx-engine] mount game=<id> ... syncMs/stage log line to console.
// M450: optional renderer option is forwarded to withMountTiming; when it provides
// renderFrame the record carries measured frameMs/frameMsStatus=measured/renderer=wired,
// otherwise frameMs stays null/not-measured/not-wired. Missing/abnormal timing APIs,
// forged or inconsistent frameMs records fail closed with ok:false and a "mount failed"
// line, never a misleading ok line. Throwing accessors on the caller's options or on
// the timing outcome also fail closed: the guard never throws a raw exception out of mount.
// M459: mountEntries(entries, options) / createGame(...).mountEntries(entries, options)
// creates the M454 pipeline through the shared bundle mountPipeline.createWxMountPipeline,
// passes wx.createCanvas() (or injected canvas/host) and games/<id>/package.bin AIR1
// bytes (or injected bundle), and wraps pipeline.renderer with M431 withMountTiming so
// the timed renderFrame yields a measured frameMs from the injected clock. The success
// outcome's result is the created pipeline (dispose()/getStats()). Missing
// canvas/WebGL2/engine pipeline API/bundle/kernel/entries fail closed with a structured
// error and a "mount failed" line; resources are disposed on mount failure.
module.exports = function startAuditWxSubpackage(factoryOptions) {
  var engine = require('../../shared/audit-engine.js');
  var GAME_ID = ${JSON.stringify(gameId)};
  var PACKAGE_BIN_PATH = 'games/' + GAME_ID + '/package.bin';
  var ENGINE_LOG_PREFIX = '[audit-wx-engine]';
  var MOUNT_LOG_SUCCESS_PREFIX = ENGINE_LOG_PREFIX + ' mount game=';
  var MOUNT_TIMING_SCHEMA_VERSION = 'audit-wx-engine-mount-timing/1';
  var MOUNT_TIMING_EVIDENCE_LAYER = 'L1-static-host-shim';
  var ALLOWED_OPTION_KEYS = ['gen', 'clock', 'log', 'compileTrace', 'renderer'];
  var MOUNT_ENTRIES_ALLOWED_OPTION_KEYS = ['gen', 'clock', 'log', 'compileTrace', 'canvas', 'host', 'gl', 'bundle', 'kernelSession', 'kernelExports', 'viewport', 'capacity', 'clearColor', 'preserveDrawingBuffer', 'antialias', 'glyphCanvas', 'glyphAtlas', 'textProvider', 'layoutOptions', 'treeKey', 'ownsSession'];
  var PIPELINE_FORWARD_KEYS = ['gl', 'viewport', 'capacity', 'clearColor', 'preserveDrawingBuffer', 'antialias', 'glyphCanvas', 'glyphAtlas', 'textProvider', 'layoutOptions', 'treeKey', 'ownsSession'];
  var GAME_ID_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
  function isPlainOptions(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
  function describeValue(value) {
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'string') return 'string';
    if (typeof value === 'number') return 'number';
    if (typeof value === 'function') return 'function';
    if (Array.isArray(value)) return 'array';
    return typeof value;
  }
  function errorMessage(error) {
    return error && typeof error.message === 'string' ? error.message : String(error);
  }
  function safeGameToken(value) {
    return typeof value === 'string' && GAME_ID_TOKEN_RE.test(value) ? value : null;
  }
  function defaultMountLog(line) {
    var text = String(line);
    if (typeof console === 'undefined' || !console) {
      throw new Error('console unavailable');
    }
    if (text.indexOf(MOUNT_LOG_SUCCESS_PREFIX) === 0) {
      if (typeof console.log !== 'function') throw new Error('console.log unavailable');
      console.log(text);
      return;
    }
    if (typeof console.error === 'function') {
      console.error(text);
      return;
    }
    if (typeof console.log === 'function') {
      console.log(text);
      return;
    }
    throw new Error('console.log/console.error unavailable');
  }
  function emitFailureLine(logOption, line) {
    try {
      if (typeof logOption === 'function') {
        logOption(line);
        return true;
      }
      if (logOption === undefined) {
        defaultMountLog(line);
        return true;
      }
    } catch (error) {
      return false;
    }
    return false;
  }
  function safeReadLog(value) {
    try {
      if (!isPlainOptions(value)) return undefined;
      var logValue = value.log;
      return typeof logValue === 'function' ? logValue : undefined;
    } catch (error) {
      return undefined;
    }
  }
  function pickFailureLogger(baseOptions, overrides) {
    var picked = safeReadLog(overrides);
    if (picked !== undefined) return picked;
    picked = safeReadLog(baseOptions);
    if (picked !== undefined) return picked;
    return undefined;
  }
  function failureOutcome(code, message, field, logOption) {
    var token = safeGameToken(GAME_ID);
    var text = String(message === undefined || message === null ? 'unknown error' : message);
    var logLine = ENGINE_LOG_PREFIX + ' mount failed game=' + (token === null ? 'null' : token)
      + ' code=' + code + ' stage=null message=' + JSON.stringify(text);
    var logged = emitFailureLine(logOption, logLine);
    return {
      ok: false,
      status: 'failed',
      schemaVersion: MOUNT_TIMING_SCHEMA_VERSION,
      evidenceLayer: MOUNT_TIMING_EVIDENCE_LAYER,
      record: null,
      result: undefined,
      error: {
        code: code,
        message: text,
        stage: null,
        field: field === undefined ? null : field
      },
      logLine: logLine,
      logged: logged
    };
  }
  function mergeTimingOptions(baseOptions, overrides) {
    var merged = {};
    var sources = [baseOptions, overrides];
    var labels = ['options', 'overrides'];
    for (var i = 0; i < sources.length; i += 1) {
      var source = sources[i];
      if (source === undefined) continue;
      if (!isPlainOptions(source)) {
        return {
          errorCode: 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS',
          errorMessage: 'timing ' + labels[i] + ' must be a plain object, got ' + describeValue(source),
          field: labels[i]
        };
      }
      var keys;
      try {
        keys = Object.keys(source);
      } catch (error) {
        return {
          errorCode: 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS',
          errorMessage: 'failed to read timing ' + labels[i] + ' keys: ' + errorMessage(error),
          field: labels[i]
        };
      }
      for (var k = 0; k < keys.length; k += 1) {
        var key = keys[k];
        if (ALLOWED_OPTION_KEYS.indexOf(key) < 0) {
          return {
            errorCode: 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS',
            errorMessage: 'unknown or non-overridable timing option "' + key + '" (allowed: ' + ALLOWED_OPTION_KEYS.join(', ') + '); gameId is fixed by the subpackage entry',
            field: key
          };
        }
        try {
          merged[key] = source[key];
        } catch (error) {
          return {
            errorCode: 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS',
            errorMessage: 'failed to read timing option "' + key + '": ' + errorMessage(error),
            field: key
          };
        }
      }
    }
    return { errorCode: null, errorMessage: null, field: null, options: merged };
  }
  function frameRecordConsistent(record, logLine) {
    var frameMs = record.frameMs;
    if (frameMs === null) {
      return record.frameMsStatus === 'not-measured'
        && record.frameMsMeasured === false
        && record.renderer === 'not-wired'
        && logLine.indexOf(' frameMs=null frameMsStatus=not-measured ') >= 0;
    }
    if (typeof frameMs !== 'number' || !isFinite(frameMs) || frameMs < 0) return false;
    return record.frameMsStatus === 'measured'
      && record.frameMsMeasured === true
      && record.renderer === 'wired'
      && logLine.indexOf(' frameMs=') >= 0
      && logLine.indexOf(' frameMs=null ') < 0
      && logLine.indexOf(' frameMsStatus=measured ') >= 0;
  }
  function resolveTimingFunction(engineValue) {
    if (engineValue === null || engineValue === undefined) return { fn: null, error: null };
    if (typeof engineValue !== 'object' && typeof engineValue !== 'function') return { fn: null, error: null };
    try {
      var fn = engineValue.withMountTiming;
      return { fn: typeof fn === 'function' ? fn : null, error: null };
    } catch (error) {
      return { fn: null, error: errorMessage(error) };
    }
  }
  function runTimedMount(baseOptions, mountFn, overrides) {
    var fallbackLog;
    try {
      fallbackLog = pickFailureLogger(baseOptions, overrides);
    } catch (error) {
      fallbackLog = undefined;
    }
    try {
      var mergedResult = mergeTimingOptions(baseOptions, overrides);
      if (mergedResult.errorCode !== null) {
        return failureOutcome(mergedResult.errorCode, mergedResult.errorMessage, mergedResult.field, fallbackLog);
      }
      var merged = mergedResult.options;
      var logOption = merged.log;
      var resolution = resolveTimingFunction(engine);
      if (resolution.error !== null) {
        return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_UNAVAILABLE', 'reading engine.withMountTiming threw: ' + resolution.error, 'engine', logOption);
      }
      if (resolution.fn === null) {
        return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_UNAVAILABLE', 'engine bundle does not export a callable withMountTiming (M431); timed mount entry fails closed', 'engine', logOption);
      }
      var timingOptions = { gameId: GAME_ID, mount: mountFn };
      if (Object.prototype.hasOwnProperty.call(merged, 'gen')) timingOptions.gen = merged.gen;
      if (Object.prototype.hasOwnProperty.call(merged, 'clock')) timingOptions.clock = merged.clock;
      if (Object.prototype.hasOwnProperty.call(merged, 'compileTrace')) timingOptions.compileTrace = merged.compileTrace;
      if (Object.prototype.hasOwnProperty.call(merged, 'renderer')) timingOptions.renderer = merged.renderer;
      timingOptions.log = typeof logOption === 'function' ? logOption : (logOption === undefined ? defaultMountLog : logOption);
      var outcome;
      try {
        outcome = resolution.fn.call(engine, timingOptions);
      } catch (error) {
        return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_FAILED', 'withMountTiming threw: ' + errorMessage(error), 'mount', logOption);
      }
      if (outcome !== null && (typeof outcome === 'object' || typeof outcome === 'function')) {
        var thenValue = outcome.then;
        if (typeof thenValue === 'function') {
          try {
            thenValue.call(outcome, function () {}, function () {});
          } catch (error) { /* ignore */ }
          return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', 'withMountTiming returned a thenable; wx mount timing is synchronous', 'mount', logOption);
        }
      }
      if (outcome === null || typeof outcome !== 'object') {
        return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', 'withMountTiming returned a non-object outcome', 'mount', logOption);
      }
      var outcomeOk = outcome.ok;
      var outcomeStatus = outcome.status;
      var outcomeLogLine = outcome.logLine;
      if (outcomeOk === true) {
        var record = outcome.record;
        if (record === null || typeof record !== 'object' || Array.isArray(record) || typeof outcomeLogLine !== 'string') {
          return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', 'withMountTiming returned a success outcome without a record/logLine', 'mount', logOption);
        }
        if (outcomeStatus !== 'ok' || record.ok !== true || record.status !== 'ok' || record.gameId !== GAME_ID
          || !frameRecordConsistent(record, outcomeLogLine)
          || typeof record.syncMs !== 'number' || !isFinite(record.syncMs) || record.syncMs < 0
          || outcomeLogLine.indexOf(MOUNT_LOG_SUCCESS_PREFIX + GAME_ID + ' ') !== 0) {
          return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', 'withMountTiming returned an inconsistent success outcome', 'mount', logOption);
        }
        return outcome;
      }
      if (outcomeOk === false && outcomeStatus === 'failed') {
        var outcomeError = outcome.error;
        if (outcomeError && typeof outcomeError === 'object' && !Array.isArray(outcomeError)
          && typeof outcomeError.code === 'string'
          && typeof outcomeLogLine === 'string' && outcomeLogLine.indexOf(MOUNT_LOG_SUCCESS_PREFIX) !== 0) {
          return outcome;
        }
      }
      return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', 'withMountTiming returned an unrecognized outcome', 'mount', logOption);
    } catch (error) {
      return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', 'reading timing options or outcome threw: ' + errorMessage(error), 'mount', fallbackLog);
    }
  }
  function hasOwn(target, key) {
    return Object.prototype.hasOwnProperty.call(target, key);
  }
  function safeDisposePipeline(pipeline) {
    if (pipeline && typeof pipeline.dispose === 'function') {
      try {
        pipeline.dispose();
      } catch (error) {
        /* dispose failures must not mask the structured failure outcome */
      }
    }
  }
  function mergeMountEntriesOptions(baseOptions, overrides) {
    var merged = {};
    var sources = [baseOptions, overrides];
    var labels = ['options', 'overrides'];
    for (var i = 0; i < sources.length; i += 1) {
      var source = sources[i];
      if (source === undefined) continue;
      if (!isPlainOptions(source)) {
        return {
          errorCode: 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS',
          errorMessage: 'mountEntries ' + labels[i] + ' must be a plain object, got ' + describeValue(source),
          field: labels[i]
        };
      }
      var keys;
      try {
        keys = Object.keys(source);
      } catch (error) {
        return {
          errorCode: 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS',
          errorMessage: 'failed to read mountEntries ' + labels[i] + ' keys: ' + errorMessage(error),
          field: labels[i]
        };
      }
      for (var k = 0; k < keys.length; k += 1) {
        var key = keys[k];
        if (MOUNT_ENTRIES_ALLOWED_OPTION_KEYS.indexOf(key) < 0) {
          return {
            errorCode: 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS',
            errorMessage: 'unknown or non-overridable mountEntries option "' + key + '" (allowed: ' + MOUNT_ENTRIES_ALLOWED_OPTION_KEYS.join(', ') + '); gameId is fixed by the subpackage entry',
            field: key
          };
        }
        try {
          merged[key] = source[key];
        } catch (error) {
          return {
            errorCode: 'WX_WX_SUBPACKAGE_MOUNT_INVALID_OPTIONS',
            errorMessage: 'failed to read mountEntries option "' + key + '": ' + errorMessage(error),
            field: key
          };
        }
      }
    }
    return { errorCode: null, errorMessage: null, field: null, options: merged };
  }
  function resolvePipelineApi(engineValue) {
    if (engineValue === null || engineValue === undefined) return { create: null, timing: null, error: null };
    if (typeof engineValue !== 'object' && typeof engineValue !== 'function') return { create: null, timing: null, error: null };
    try {
      var timing = engineValue.withMountTiming;
      var create = null;
      var namespace = engineValue.mountPipeline;
      if (namespace && (typeof namespace === 'object' || typeof namespace === 'function') && typeof namespace.createWxMountPipeline === 'function') {
        create = namespace.createWxMountPipeline;
      } else if (typeof engineValue.createWxMountPipeline === 'function') {
        create = engineValue.createWxMountPipeline;
      }
      return {
        create: typeof create === 'function' ? create : null,
        timing: typeof timing === 'function' ? timing : null,
        error: null
      };
    } catch (error) {
      return { create: null, timing: null, error: errorMessage(error) };
    }
  }
  function getWxHost() {
    if (typeof wx !== 'undefined' && wx) return wx;
    return null;
  }
  function createCanvasFromWx() {
    var host = getWxHost();
    if (!host || typeof host.createCanvas !== 'function') {
      return { ok: false, message: 'wx.createCanvas is unavailable in this host' };
    }
    try {
      return { ok: true, canvas: host.createCanvas() };
    } catch (error) {
      return { ok: false, message: 'wx.createCanvas() threw: ' + errorMessage(error) };
    }
  }
  function readPackageBinForMount() {
    var host = getWxHost();
    if (!host || typeof host.getFileSystemManager !== 'function') {
      return { ok: false, message: 'wx.getFileSystemManager is unavailable to read ' + PACKAGE_BIN_PATH };
    }
    var fsm;
    try {
      fsm = host.getFileSystemManager();
    } catch (error) {
      return { ok: false, message: 'wx.getFileSystemManager() threw: ' + errorMessage(error) };
    }
    if (!fsm || typeof fsm.readFileSync !== 'function') {
      return { ok: false, message: 'file system manager does not expose readFileSync for ' + PACKAGE_BIN_PATH };
    }
    try {
      var raw = fsm.readFileSync(PACKAGE_BIN_PATH);
      if (raw === null || raw === undefined) {
        return { ok: false, message: 'readFileSync(' + PACKAGE_BIN_PATH + ') returned ' + String(raw) };
      }
      if (ArrayBuffer.isView(raw)) return { ok: true, value: raw };
      if (Object.prototype.toString.call(raw) === '[object ArrayBuffer]') return { ok: true, value: new Uint8Array(raw) };
      return { ok: false, message: 'readFileSync(' + PACKAGE_BIN_PATH + ') returned an unsupported byte source (' + describeValue(raw) + ')' };
    } catch (error) {
      return { ok: false, message: 'reading ' + PACKAGE_BIN_PATH + ' failed: ' + errorMessage(error) };
    }
  }
  function runMountEntries(baseOptions, entries, overrides) {
    var fallbackLog;
    try {
      fallbackLog = pickFailureLogger(baseOptions, overrides);
    } catch (error) {
      fallbackLog = undefined;
    }
    var pipelineRef = null;
    try {
      var mergedResult = mergeMountEntriesOptions(baseOptions, overrides);
      if (mergedResult.errorCode !== null) {
        return failureOutcome(mergedResult.errorCode, mergedResult.errorMessage, mergedResult.field, fallbackLog);
      }
      var merged = mergedResult.options;
      var logOption = merged.log;
      if (hasOwn(merged, 'log') && typeof logOption !== 'function') {
        return failureOutcome('WX_MOUNT_TIMING_INVALID_LOG', 'withMountTiming: options.log must be a function, got ' + describeValue(logOption), 'log', fallbackLog);
      }
      var customLog = typeof logOption === 'function' ? logOption : null;
      var entryLogArg = customLog === null ? undefined : customLog;
      if (!Array.isArray(entries)) {
        return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_ENTRIES_INVALID_ENTRIES', 'mountEntries: entries must be an array, got ' + describeValue(entries), 'entries', entryLogArg);
      }
      var api = resolvePipelineApi(engine);
      if (api.error !== null) {
        return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_PIPELINE_UNAVAILABLE', 'reading engine mount pipeline API threw: ' + api.error, 'engine', entryLogArg);
      }
      if (api.create === null || api.timing === null) {
        return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_PIPELINE_UNAVAILABLE', 'engine bundle must export mountPipeline.createWxMountPipeline and withMountTiming (M454/M431); mountEntries fails closed', 'engine', entryLogArg);
      }
      var pipelineOptions = { gameId: GAME_ID };
      if (hasOwn(merged, 'canvas')) {
        pipelineOptions.canvas = merged.canvas;
      } else if (hasOwn(merged, 'host')) {
        pipelineOptions.host = merged.host;
      } else {
        var canvasResult = createCanvasFromWx();
        if (!canvasResult.ok) {
          return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_ENTRIES_CANVAS_UNAVAILABLE', 'mountEntries: ' + canvasResult.message + ' (inject options.canvas or options.host for tests)', 'canvas', entryLogArg);
        }
        pipelineOptions.canvas = canvasResult.canvas;
      }
      if (hasOwn(merged, 'bundle')) {
        pipelineOptions.bundle = merged.bundle;
      } else {
        var bundleRead = readPackageBinForMount();
        if (!bundleRead.ok) {
          return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_ENTRIES_BUNDLE_UNAVAILABLE', 'mountEntries: ' + bundleRead.message + '; pass options.bundle to supply template data', 'bundle', entryLogArg);
        }
        pipelineOptions.bundle = bundleRead.value;
      }
      if (hasOwn(merged, 'kernelSession')) pipelineOptions.kernelSession = merged.kernelSession;
      if (hasOwn(merged, 'kernelExports')) pipelineOptions.kernelExports = merged.kernelExports;
      if (!hasOwn(pipelineOptions, 'kernelSession') && !hasOwn(pipelineOptions, 'kernelExports')) {
        return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_ENTRIES_KERNEL_UNAVAILABLE', 'mountEntries: options.kernelSession or options.kernelExports is required; the subpackage factory never fabricates a kernel session', 'kernelSession', entryLogArg);
      }
      for (var fi = 0; fi < PIPELINE_FORWARD_KEYS.length; fi += 1) {
        var fk = PIPELINE_FORWARD_KEYS[fi];
        if (hasOwn(merged, fk)) pipelineOptions[fk] = merged[fk];
      }
      if (hasOwn(merged, 'clock')) pipelineOptions.clock = merged.clock;
      if (customLog !== null) pipelineOptions.log = customLog;
      var pipeline;
      try {
        pipeline = api.create.call(engine, pipelineOptions);
      } catch (error) {
        return failureOutcome(
          error && typeof error.code === 'string' ? error.code : 'WX_WX_SUBPACKAGE_MOUNT_PIPELINE_CREATE_FAILED',
          errorMessage(error),
          error && error.field !== undefined ? error.field : 'pipeline',
          entryLogArg
        );
      }
      if (pipeline === null || typeof pipeline !== 'object' || typeof pipeline.mount !== 'function' || !pipeline.renderer || typeof pipeline.renderer.renderFrame !== 'function') {
        return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_PIPELINE_INVALID', 'createWxMountPipeline returned an invalid pipeline (mount()/renderer.renderFrame missing)', 'pipeline', entryLogArg);
      }
      pipelineRef = pipeline;
      var capturedError = null;
      var timingOptions = {
        gameId: GAME_ID,
        renderer: pipeline.renderer,
        log: function () {},
        mount: function (timer) {
          try {
            var mounted = pipeline.mount(entries);
            if (mounted && mounted.stats && typeof mounted.stats.boxes === 'number' && isFinite(mounted.stats.boxes) && mounted.stats.boxes >= 0 && Math.floor(mounted.stats.boxes) === mounted.stats.boxes) {
              timer.setMetric('boxes', mounted.stats.boxes);
            }
            return pipeline;
          } catch (error) {
            capturedError = error;
            throw error;
          }
        }
      };
      if (hasOwn(merged, 'gen')) timingOptions.gen = merged.gen;
      if (hasOwn(merged, 'clock')) timingOptions.clock = merged.clock;
      if (hasOwn(merged, 'compileTrace')) timingOptions.compileTrace = merged.compileTrace;
      var outcome;
      try {
        outcome = api.timing.call(engine, timingOptions);
      } catch (error) {
        safeDisposePipeline(pipelineRef);
        return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_FAILED', 'withMountTiming threw: ' + errorMessage(error), 'mount', entryLogArg);
      }
      if (outcome !== null && (typeof outcome === 'object' || typeof outcome === 'function')) {
        var thenValue = outcome.then;
        if (typeof thenValue === 'function') {
          try {
            thenValue.call(outcome, function () {}, function () {});
          } catch (error) {
            /* ignore */
          }
          safeDisposePipeline(pipelineRef);
          return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', 'withMountTiming returned a thenable; mountEntries is synchronous', 'mount', entryLogArg);
        }
      }
      if (outcome !== null && typeof outcome === 'object' && outcome.ok === true) {
        var record = outcome.record;
        var outcomeLogLine = outcome.logLine;
        if (record === null || typeof record !== 'object' || Array.isArray(record) || typeof outcomeLogLine !== 'string'
          || outcome.status !== 'ok' || record.ok !== true || record.status !== 'ok' || record.gameId !== GAME_ID
          || !frameRecordConsistent(record, outcomeLogLine)
          || typeof record.syncMs !== 'number' || !isFinite(record.syncMs) || record.syncMs < 0
          || record.frameMsStatus !== 'measured' || record.frameMsMeasured !== true || record.renderer !== 'wired'
          || typeof record.frameMs !== 'number' || !isFinite(record.frameMs) || record.frameMs < 0
          || outcomeLogLine.indexOf(MOUNT_LOG_SUCCESS_PREFIX + GAME_ID + ' ') !== 0) {
          safeDisposePipeline(pipelineRef);
          return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', 'withMountTiming returned an inconsistent mountEntries success outcome', 'mount', entryLogArg);
        }
        var emitOk = true;
        var emitError = null;
        try {
          if (customLog !== null) customLog(outcomeLogLine);
          else defaultMountLog(outcomeLogLine);
        } catch (error) {
          emitOk = false;
          emitError = error;
        }
        if (!emitOk) {
          safeDisposePipeline(pipelineRef);
          return failureOutcome('WX_MOUNT_TIMING_LOG_FAILED', 'logger threw while emitting mount log line: ' + errorMessage(emitError), 'log', entryLogArg);
        }
        return outcome;
      }
      if (outcome && outcome.ok === false && outcome.status === 'failed' && outcome.error && typeof outcome.error === 'object' && typeof outcome.error.code === 'string' && typeof outcome.logLine === 'string' && outcome.logLine.indexOf(MOUNT_LOG_SUCCESS_PREFIX) !== 0) {
        safeDisposePipeline(pipelineRef);
        if (capturedError !== null && typeof capturedError === 'object' && typeof capturedError.code === 'string') {
          return failureOutcome(capturedError.code, 'mountEntries pipeline mount failed: ' + errorMessage(capturedError), capturedError.field === undefined ? null : capturedError.field, entryLogArg);
        }
        return failureOutcome(outcome.error.code, typeof outcome.error.message === 'string' ? outcome.error.message : 'withMountTiming failed', outcome.error.field === undefined ? null : outcome.error.field, entryLogArg);
      }
      safeDisposePipeline(pipelineRef);
      if (capturedError !== null && typeof capturedError === 'object' && typeof capturedError.code === 'string') {
        return failureOutcome(capturedError.code, 'mountEntries pipeline mount failed: ' + errorMessage(capturedError), capturedError.field === undefined ? null : capturedError.field, entryLogArg);
      }
      return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_TIMING_INVALID_RESULT', 'withMountTiming returned an unrecognized mountEntries outcome', 'mount', entryLogArg);
    } catch (error) {
      safeDisposePipeline(pipelineRef);
      return failureOutcome('WX_WX_SUBPACKAGE_MOUNT_ENTRIES_FAILED', 'reading mountEntries options or outcome threw: ' + errorMessage(error), 'mountEntries', fallbackLog);
    }
  }
  return {
    gameId: GAME_ID,
    engine: engine,
    mount: function (mountFn, overrides) {
      return runTimedMount(factoryOptions, mountFn, overrides);
    },
    createGame: function (gameOptions) {
      return {
        gameId: GAME_ID,
        engine: engine,
        mount: function (mountFn, overrides) {
          return runTimedMount(gameOptions, mountFn, overrides);
        },
        mountEntries: function (entries, overrides) {
          return runMountEntries(gameOptions, entries, overrides);
        }
      };
    },
    mountEntries: function (entries, overrides) {
      return runMountEntries(factoryOptions, entries, overrides);
    }
  };
};
`].join('\n')}\n`;
}

const AUDIT_ROOT_ABS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_ENGINE_ENTRY_ABS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'engine-entry.mjs');

// M425：--wasm 可重复（G1）。rawSources 为空时 rawDests 走 M288 的 declared-only
// 预置语义（包内文件必须已存在，构建后在 clean 前校验）；有源时 --wasm-out
// 与 --wasm 按出现顺序位置配对，数量不一致直接 usage/plan 拒绝。
function resolveAuditWasmOverride(options, logicalName) {
  if (Object.prototype.hasOwnProperty.call(options, 'auditWasmOverrides')
    && options.auditWasmOverrides !== undefined && options.auditWasmOverrides !== null) {
    const overrides = options.auditWasmOverrides;
    if (typeof overrides !== 'object' || Array.isArray(overrides)) {
      throw new WxBuildError('options.auditWasmOverrides must be an object { layout?, font? }', 'WX_BUILD_INVALID_AUDIT_WASM');
    }
    const value = overrides[logicalName];
    if (value !== undefined) {
      if (typeof value !== 'string' || !value.trim()) {
        throw new WxBuildError(`options.auditWasmOverrides.${logicalName} must be a non-empty host path`, 'WX_BUILD_INVALID_AUDIT_WASM');
      }
      return value;
    }
  }
  if (logicalName === 'layout' && Object.prototype.hasOwnProperty.call(options, 'layoutWasmPath')
    && options.layoutWasmPath !== undefined && options.layoutWasmPath !== null) {
    if (typeof options.layoutWasmPath !== 'string' || !options.layoutWasmPath.trim()) {
      throw new WxBuildError('options.layoutWasmPath must be a non-empty host path', 'WX_BUILD_INVALID_AUDIT_WASM');
    }
    return options.layoutWasmPath;
  }
  if (logicalName === 'font' && Object.prototype.hasOwnProperty.call(options, 'fontWasmPath')
    && options.fontWasmPath !== undefined && options.fontWasmPath !== null) {
    if (typeof options.fontWasmPath !== 'string' || !options.fontWasmPath.trim()) {
      throw new WxBuildError('options.fontWasmPath must be a non-empty host path', 'WX_BUILD_INVALID_AUDIT_WASM');
    }
    return options.fontWasmPath;
  }
  return null;
}

function hasEngineBundleIntent(options) {
  return (options.engineEntry !== undefined && options.engineEntry !== null)
    || (options.engineBundle !== undefined && options.engineBundle !== null && options.engineBundle !== false);
}

function hasAuditWasmOverride(options) {
  if (options.auditWasmOverrides && typeof options.auditWasmOverrides === 'object' && !Array.isArray(options.auditWasmOverrides)) {
    if (options.auditWasmOverrides.layout !== undefined || options.auditWasmOverrides.font !== undefined) return true;
  }
  return (options.layoutWasmPath !== undefined && options.layoutWasmPath !== null)
    || (options.fontWasmPath !== undefined && options.fontWasmPath !== null);
}

// M1460 staging policy: auto-stage both dist wasm at the canonical runtime
// paths for engine-bundle builds (wx-engine-boot is the only runtime path
// that loads audit wasm, and it runs inside the shared engine bundle), for
// explicit stageAuditWasm:true callers, and whenever audit wasm overrides
// are supplied. Probe-only builds (no engine bundle, no explicit wasm
// request) keep the historical wasm-free default so existing probe/font
// fixtures and launcher "probe wasm skipped" behavior stay byte-stable.
// Explicit opt-outs: stageAuditWasm === false (or legacy 'never').
export function auditWasmStagingForBuild(options = {}) {
  if (options.stageAuditWasm === false || options.stageAuditWasm === 'never') return false;
  if (options.stageAuditWasm === true) return true;
  if (hasEngineBundleIntent(options)) return true;
  if (hasAuditWasmOverride(options)) return true;
  return false;
}

function resolveAuditWasmAssets(options, cwdAbs, existingAssets) {
  if (!auditWasmStagingForBuild(options)) return [];
  const haveLayout = existingAssets.some((a) => a.dest === AUDIT_WASM_PACKAGE_PATHS.layout);
  const haveFont = existingAssets.some((a) => a.dest === AUDIT_WASM_PACKAGE_PATHS.font);
  const staged = [];
  for (const logicalName of ['layout', 'font']) {
    if (logicalName === 'layout' && haveLayout) continue;
    if (logicalName === 'font' && haveFont) continue;
    const spec = AUDIT_DIST_WASM[logicalName];
    const override = resolveAuditWasmOverride(options, logicalName);
    const hostPath = override !== null ? path.resolve(cwdAbs, override) : auditDistWasmPath(logicalName);
    let bytes;
    try {
      const stat = fs.statSync(hostPath);
      if (!stat.isFile()) throw new WxBuildError(`audit wasm '${logicalName}' source is not a file: ${hostPath}`, 'WX_BUILD_ASSET_NOT_FOUND');
      bytes = fs.readFileSync(hostPath);
    } catch (e) {
      if (e instanceof WxBuildError) throw e;
      throw new WxBuildError(`audit wasm '${logicalName}' source not found: ${hostPath} (${e && e.message ? e.message : String(e)}); pass options.auditWasmOverrides.${logicalName} / options.stageAuditWasm=false to override`, 'WX_BUILD_ASSET_NOT_FOUND');
    }
    staged.push({
      sourcePath: hostPath,
      dest: spec.packagePath,
      bytes,
      logicalName,
      auditWasm: true,
    });
  }
  return staged;
}

const FONT_ASSET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.(faf1|fontasset)$/i;
const FONT_ASSET_DIR_SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function validateFontAssetFileName(fileName) {
  const label = 'options.fontAssets[].fileName';
  if (typeof fileName !== 'string' || !fileName.trim()) {
    throw new WxBuildError(`${label} must be a non-empty string`, 'WX_BUILD_INVALID_FONT_ASSET');
  }
  if (fileName.includes('/') || fileName.includes('\\') || fileName.includes('\0')) {
    throw new WxBuildError(`${label} "${fileName}" must be a bare file name (no directories)`, 'WX_BUILD_INVALID_FONT_ASSET');
  }
  const clean = assertSafePackageSegments(fileName, label, 'WX_BUILD_INVALID_FONT_ASSET');
  if (!FONT_ASSET_NAME_RE.test(clean)) {
    throw new WxBuildError(`${label} "${fileName}" must match [A-Za-z0-9][A-Za-z0-9._-]*.(faf1|fontasset) (FontAsset blob)`, 'WX_BUILD_INVALID_FONT_ASSET');
  }
  return clean;
}

function validateFontAssetRelDir(relDir) {
  if (relDir === undefined || relDir === null || relDir === '') return '';
  const label = 'options.fontAssets[].relDir';
  if (typeof relDir !== 'string') {
    throw new WxBuildError(`${label} must be a string`, 'WX_BUILD_INVALID_FONT_ASSET');
  }
  const clean = assertSafePackageSegments(relDir, label, 'WX_BUILD_INVALID_FONT_ASSET');
  for (const seg of clean.split('/')) {
    if (!FONT_ASSET_DIR_SEG_RE.test(seg)) {
      throw new WxBuildError(`${label} segment "${seg}" must match [A-Za-z0-9][A-Za-z0-9._-]*`, 'WX_BUILD_INVALID_FONT_ASSET');
    }
  }
  return clean;
}

function resolveFontAssetSubpackageId(options, templates, entry) {
  const declared = templates.map((t) => t.gameId);
  const explicit = entry.subpackage !== undefined && entry.subpackage !== null
    ? entry.subpackage
    : (options.fontAssetSubpackage !== undefined && options.fontAssetSubpackage !== null
      ? options.fontAssetSubpackage
      : null);
  if (explicit !== null) {
    if (typeof explicit !== 'string' || !explicit.trim()) {
      throw new WxBuildError('font asset subpackage must be a non-empty string', 'WX_BUILD_INVALID_FONT_ASSET');
    }
    if (!declared.includes(explicit)) {
      throw new WxBuildError(
        `font asset subpackage "${explicit}" is not a declared subpackage (declared: ${declared.join(', ') || 'none'})`,
        'WX_BUILD_INVALID_FONT_ASSET',
      );
    }
    return explicit;
  }
  if (declared.length === 0) {
    throw new WxBuildError('fontAssets require at least one declared subpackage (template input)', 'WX_BUILD_INVALID_FONT_ASSET');
  }
  return declared[0];
}

function resolveFontAssetBytes(entry, index, cwdAbs) {
  const label = `options.fontAssets[${index}]`;
  const hasBytes = entry.bytes !== undefined && entry.bytes !== null;
  const hasFile = entry.filePath !== undefined && entry.filePath !== null;
  if (hasBytes && hasFile) {
    throw new WxBuildError(`${label} must supply exactly one of bytes / filePath`, 'WX_BUILD_INVALID_FONT_ASSET');
  }
  if (!hasBytes && !hasFile) {
    throw new WxBuildError(`${label} must supply bytes (Uint8Array/Buffer/ArrayBuffer) or filePath (host path)`, 'WX_BUILD_INVALID_FONT_ASSET');
  }
  if (hasBytes) {
    const value = entry.bytes;
    if (value instanceof Uint8Array) return { bytes: Buffer.from(value), sourcePath: null };
    if (value instanceof ArrayBuffer) return { bytes: Buffer.from(new Uint8Array(value)), sourcePath: null };
    if (ArrayBuffer.isView(value)) return { bytes: Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)), sourcePath: null };
    throw new WxBuildError(`${label}.bytes must be a Uint8Array/Buffer/ArrayBuffer/ArrayBufferView`, 'WX_BUILD_INVALID_FONT_ASSET');
  }
  if (typeof entry.filePath !== 'string' || !entry.filePath.trim()) {
    throw new WxBuildError(`${label}.filePath must be a non-empty host path`, 'WX_BUILD_INVALID_FONT_ASSET');
  }
  const { abs, bytes } = loadHostAssetBytes(entry.filePath, cwdAbs, `${label}.filePath`);
  return { bytes, sourcePath: abs };
}

function collectFontAssets(options, templates, cwdAbs) {
  const raw = options.fontAssets;
  if (raw === undefined || raw === null) {
    if (options.fontAssetSubpackage !== undefined && options.fontAssetSubpackage !== null
      && typeof options.fontAssetSubpackage === 'string' && options.fontAssetSubpackage.trim()) {
      throw new WxBuildError(
        'options.fontAssetSubpackage requires options.fontAssets (FontAsset subpackage placement)',
        'WX_BUILD_INVALID_FONT_ASSET',
      );
    }
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new WxBuildError('options.fontAssets must be an array of { bytes|filePath, fileName, subpackage?, relDir? }', 'WX_BUILD_INVALID_FONT_ASSET');
  }
  return raw.map((entry, index) => {
    const label = `options.fontAssets[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new WxBuildError(`${label} must be an object { bytes|filePath, fileName, subpackage?, relDir? }`, 'WX_BUILD_INVALID_FONT_ASSET');
    }
    const fileName = validateFontAssetFileName(entry.fileName);
    const relDir = validateFontAssetRelDir(entry.relDir);
    const gameId = resolveFontAssetSubpackageId(options, templates, entry);
    const dest = relDir ? `games/${gameId}/${relDir}/${fileName}` : `games/${gameId}/${fileName}`;
    const { bytes, sourcePath } = resolveFontAssetBytes(entry, index, cwdAbs);
    return { gameId, dest, fileName, bytes, sourcePath };
  });
}

function collectWasmAssets(options, cwdAbs) {
  const rawSources = Array.isArray(options.wasmSources)
    ? options.wasmSources.slice()
    : (Array.isArray(options.wasmSource)
      ? options.wasmSource.slice()
      : (options.wasmSource ? [options.wasmSource] : []));
  const rawDests = Array.isArray(options.wasmUrls)
    ? options.wasmUrls.slice()
    : (Array.isArray(options.wasmUrl)
      ? options.wasmUrl.slice()
      : (options.wasmUrl ? [options.wasmUrl] : []));
  for (const src of rawSources) {
    if (typeof src !== 'string' || !src.trim()) {
      throw new WxBuildError('each --wasm source must be a non-empty host path', 'WX_BUILD_INVALID_WASM_URL');
    }
  }
  for (const dest of rawDests) {
    if (typeof dest !== 'string' || !dest.trim()) {
      throw new WxBuildError('each --wasm-out destination must be a non-empty package path', 'WX_BUILD_INVALID_WASM_URL');
    }
  }
  let explicitAssets;
  if (rawSources.length === 0) {
    // 无宿主资产时只能声明包内预置路径；构建后校验该文件存在，缺失即拒绝
    // （R2 P2-2 不再默默生成缺资产的包）。
    explicitAssets = rawDests.map((dest) => {
      const clean = validateWasmUrl(dest);
      assertNotLegacyWasmDest(clean, 'options.wasmUrl (--wasm-out)');
      return { sourcePath: null, dest: clean, bytes: null };
    });
  } else {
    if (rawDests.length > 0 && rawDests.length !== rawSources.length) {
      throw new WxBuildError(
        `--wasm-out/--wasm count mismatch (${rawDests.length} destination(s) for ${rawSources.length} source(s)); pair --wasm-out positionally with --wasm`,
        'WX_BUILD_INVALID_WASM_URL',
      );
    }
    explicitAssets = rawSources.map((src, index) => {
      const { abs, bytes } = loadHostAssetBytes(src, cwdAbs, 'options.wasmSource (--wasm)');
      const fallback = path.basename(abs);
      const dest = rawDests.length > 0
        ? resolvePackageDest(rawDests[index], fallback, 'options.wasmUrl (--wasm-out)', 'WX_BUILD_INVALID_WASM_URL')
        : fallback;
      const clean = validateWasmUrl(dest);
      assertNotLegacyWasmDest(clean, 'options.wasmUrl (--wasm-out)');
      return { sourcePath: abs, dest: clean, bytes };
    });
  }
  // M1460: stage any canonical audit wasm not already supplied explicitly at
  // the EXACT runtime paths (wx-engine-boot BOOT_PREWARM_WASM_PATHS).
  // Explicit --wasm assets keep their positions/dests (backward compatible);
  // audit staging only fills missing logical slots.
  return [...explicitAssets, ...resolveAuditWasmAssets(options, cwdAbs, explicitAssets)];
}

// M425：引擎 bundle plan 阶段完成（读源 + 模块图 + 降级 + ES2018 复解析 + ES2018
// 校验）；任何缺失/非法输入都在 cleanWxBuildOutDir 之前抛错，旧产物与未标记
// 目录不留半成品。
function resolveEngineBundlePlan(options, cwdAbs) {
  const hasEntry = options.engineEntry !== undefined && options.engineEntry !== null;
  const hasBundleOpt = options.engineBundle !== undefined && options.engineBundle !== null && options.engineBundle !== false;
  if (hasEntry && (typeof options.engineEntry !== 'string' || !options.engineEntry.trim())) {
    throw new WxBuildError('options.engineEntry (--engine-entry) must be a non-empty host path', 'WX_BUILD_INVALID_ENGINE_ENTRY');
  }
  if (hasBundleOpt && options.engineBundle !== true && (typeof options.engineBundle !== 'string' || !options.engineBundle.trim())) {
    throw new WxBuildError('options.engineBundle (--engine-bundle) must be true or a non-empty host entry path', 'WX_BUILD_INVALID_ENGINE_ENTRY');
  }
  if (hasEntry && hasBundleOpt) {
    throw new WxBuildError('specify only one of options.engineEntry (--engine-entry) and options.engineBundle (--engine-bundle)', 'WX_BUILD_INVALID_ENGINE_ENTRY');
  }
  if (!hasEntry && !hasBundleOpt) return null;
  let entryAbs;
  let rootDir;
  if (hasEntry) {
    entryAbs = path.resolve(cwdAbs, options.engineEntry);
    rootDir = cwdAbs;
  } else if (typeof options.engineBundle === 'string') {
    entryAbs = path.resolve(cwdAbs, options.engineBundle);
    rootDir = cwdAbs;
  } else {
    entryAbs = DEFAULT_ENGINE_ENTRY_ABS;
    rootDir = AUDIT_ROOT_ABS;
  }
  let bundle;
  try {
    bundle = bundleEngine({ cwd: cwdAbs, entry: entryAbs, rootDir });
  } catch (e) {
    if (e instanceof EngineBundleError) throw new WxBuildError(e.message, e.code);
    throw e;
  }
  return {
    ...bundle,
    dest: ENGINE_BUNDLE_PACKAGE_PATH,
    entryAbs,
  };
}

function assertUniqueAssetDestinations(entries) {
  const seen = new Map();
  for (const { dest, label } of entries) {
    if (!dest) continue;
    const key = dest.toLowerCase();
    if (seen.has(key)) {
      throw new WxBuildError(`asset destination collision: ${label} "${dest}" collides with ${seen.get(key)}`, 'WX_BUILD_INVALID_ASSET_DEST');
    }
    seen.set(key, label);
  }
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
  // R2 P2-1：workers / wasm / font / engine bundle 校验（含宿主资产字节载入与
  // 引擎打包）全部在 assertSafeOutDir / cleanWxBuildOutDir 之前，非法值时旧
  // 产物原样保留、outDir 不留半成品；launcherGameJs 中的同码抛错仅作防御纵深。
  const workers = validateWorkersOption(options.workers);
  const probeFont = validateProbeFontOption(options.probeFont);
  if (probeFont && options.fontSource) {
    throw new WxBuildError(
      'options.probeFont (--probe-font) cannot be combined with options.fontSource (--font); use either the build-time generated probe font or a host font file',
      'WX_BUILD_INVALID_PROBE_FONT_CONFLICT',
    );
  }
  const wasmAssets = collectWasmAssets(options, cwdAbs);
  const wasmUrls = wasmAssets.map((a) => a.dest);
  const wasmAsset = wasmAssets.find((a) => a.sourcePath) || null;
  const wasmUrl = wasmUrls.length > 0 ? wasmUrls[0] : null;
  const fontAsset = options.fontSource
    ? (() => {
        const { abs, bytes } = loadHostAssetBytes(options.fontSource, cwdAbs, 'options.fontSource (--font)');
        const dest = resolvePackageDest(options.fontPath, `fonts/${path.basename(abs)}`, 'options.fontPath (--font-out)', 'WX_BUILD_INVALID_FONT_PATH');
        return { sourcePath: abs, dest: validateFontPath(dest), bytes };
      })()
    : probeFont
      ? (() => {
          const dest = resolvePackageDest(options.fontPath, `fonts/${probeFont}.ttf`, 'options.fontPath (--font-out)', 'WX_BUILD_INVALID_FONT_PATH');
          return { sourcePath: null, generated: probeFont, dest: validateFontPath(dest), bytes: buildProbeFont(probeFont) };
        })()
      : null;
  const fontPath = fontAsset ? fontAsset.dest : (options.fontPath ? validateFontPath(options.fontPath) : null);
  const subpackageFont = resolveSubpackageFontAsset(options, templates, cwdAbs);
  const subpackageFontPath = subpackageFont ? subpackageFont.dest : null;
  const fontAssets = collectFontAssets(options, templates, cwdAbs);
  const engineBundle = resolveEngineBundlePlan(options, cwdAbs);
  assertUniqueAssetDestinations([
    ...wasmAssets.map((asset, index) => ({ dest: asset.dest, label: `options.wasmUrl[${index}] (--wasm-out)` })),
    ...(fontPath ? [{ dest: fontPath, label: 'options.fontPath (--font-out)' }] : []),
    ...(subpackageFontPath ? [{ dest: subpackageFontPath, label: 'options.subpackageFontPath (--subpackage-font)' }] : []),
    ...fontAssets.map((asset, index) => ({ dest: asset.dest, label: `options.fontAssets[${index}]` })),
    ...(engineBundle ? [{ dest: engineBundle.dest, label: 'shared engine bundle' }] : []),
  ]);
  const assetSources = [
    ...wasmAssets.filter((a) => a.sourcePath).map((a) => a.sourcePath),
    fontAsset ? fontAsset.sourcePath : null,
    subpackageFont && subpackageFont.sourcePath ? subpackageFont.sourcePath : null,
    ...fontAssets.map((a) => a.sourcePath),
    engineBundle ? engineBundle.entryAbs : null,
  ].filter(Boolean);
  assertSafeOutDir({
    cwdAbs,
    outDirAbs: outDir,
    inputPaths: [...templates.map((t) => t.sourcePath).filter(Boolean), ...assetSources],
    force: options.force === true,
  });
  return {
    outDir,
    appId: options.appId || WX_BUILD_DEFAULT_APPID,
    workers,
    wasmUrl,
    wasmAsset,
    wasmAssets,
    wasmUrls,
    fontPath,
    fontAsset,
    probeFont,
    subpackageFontPath,
    subpackageFont,
    fontAssets,
    fontAssetSubpackage: options.fontAssetSubpackage || null,
    stageAuditWasm: auditWasmStagingForBuild(options),
    engineBundle,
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

  // 仅声明包内路径（无宿主源）时，资产必须在清理/写入前就存在于 outDir，
  // 否则整单拒绝且旧产物原样保留（clean 不删未知资产文件，故此校验可达）。
  const declaredOnlyAssets = [];
  for (const asset of plan.wasmAssets) {
    if (!asset.sourcePath) declaredOnlyAssets.push([asset.dest, 'options.wasmUrl']);
  }
  if (plan.fontPath && !plan.fontAsset) declaredOnlyAssets.push([plan.fontPath, 'options.fontPath']);
  for (const [declared, label] of declaredOnlyAssets) {
    const abs = path.join(outDir, declared);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch (e) {
      throw new WxBuildError(`${label} "${declared}" has no asset in the generated package (pass --wasm/--font with a host file, or place the file at that package path before building)`, 'WX_BUILD_ASSET_NOT_IN_PACKAGE');
    }
    if (!stat.isFile()) throw new WxBuildError(`${label} "${declared}" is not a file in the generated package`, 'WX_BUILD_ASSET_NOT_IN_PACKAGE');
  }

  cleanWxBuildOutDir(outDir, plan.force === true);

  // game.json 不得写空 workers 键：模拟器对 workers:"" 以 code 10009 拒绝
  //（M286 实测 B2）。workers 已在 planWxBuild 中校验（R2 P2-1）；默认只写
  // deviceOrientation + subpackages，仅显式非空 workers 时写入键。
  const manifest = {
    deviceOrientation: 'portrait',
    subpackages: plan.templates.map((t) => ({
      name: t.gameId,
      root: `games/${t.gameId}`,
    })),
  };
  if (plan.workers !== undefined) manifest.workers = plan.workers;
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

  // R2 P2-2：探针资产在构建期落包并回读校验。wasmSource/fontSource 已在
  // plan 中载入字节；仅声明 wasmUrl/fontPath（无源文件）时必须在任何写入前
  // 确认该包内相对路径已存在于 outDir（此前靠手抄进 out/ 才成立，现缺失即
  // 显式拒绝且不触碰旧产物，不生成「缺资产却报成功」的包）。
  const copiedAssets = [];
  for (const wasmAsset of plan.wasmAssets) {
    if (!wasmAsset.sourcePath) continue;
    writeBytesFile(path.join(outDir, wasmAsset.dest), wasmAsset.bytes);
    written.push(wasmAsset.dest);
    copiedAssets.push({ kind: 'wasm', source: toPosix(path.relative(path.resolve(options.cwd || process.cwd()), wasmAsset.sourcePath)), dest: wasmAsset.dest, bytes: wasmAsset.bytes.byteLength });
  }
  if (plan.fontAsset) {
    writeBytesFile(path.join(outDir, plan.fontAsset.dest), plan.fontAsset.bytes);
    written.push(plan.fontAsset.dest);
    copiedAssets.push({
      kind: 'font',
      // M478：生成式探针字体没有宿主源文件，source 记 '(generated:<variant>)'
      // （与合成 AIR1 的 '(synthetic)' 同口径）；--font 宿主拷入仍记相对路径。
      source: plan.fontAsset.generated
        ? `(generated:${plan.fontAsset.generated})`
        : toPosix(path.relative(path.resolve(options.cwd || process.cwd()), plan.fontAsset.sourcePath)),
      dest: plan.fontAsset.dest,
      bytes: plan.fontAsset.bytes.byteLength,
    });
  }
  // M482：分包字体写入对应分包目录 games/<id>/fonts/<name>.ttf，copiedAssets
  // 与主包字体同形（kind:'font' + source/dest/bytes；生成式 source 记
  // '(generated:<variant>)'，宿主拷入记相对 cwd 路径）；来源由 plan 阶段
  // 强制给出（不支持 declared-only），故每次重建都会重写、不会被 clean 吞掉。
  if (plan.subpackageFont) {
    writeBytesFile(path.join(outDir, plan.subpackageFont.dest), plan.subpackageFont.bytes);
    written.push(plan.subpackageFont.dest);
    copiedAssets.push({
      kind: 'font',
      source: plan.subpackageFont.generated
        ? `(generated:${plan.subpackageFont.generated})`
        : toPosix(path.relative(path.resolve(options.cwd || process.cwd()), plan.subpackageFont.sourcePath)),
      dest: plan.subpackageFont.dest,
      bytes: plan.subpackageFont.bytes.byteLength,
    });
  }
  // M1460: FontAsset blobs (.faf1 / *.fontasset) land ONLY under their target
  // subpackage root games/<id>/… — never the main package (§3.4-3/§3.3.3).
  const fontAssetManifest = [];
  for (const asset of plan.fontAssets || []) {
    writeBytesFile(path.join(outDir, asset.dest), asset.bytes);
    written.push(asset.dest);
    const source = asset.sourcePath
      ? toPosix(path.relative(path.resolve(options.cwd || process.cwd()), asset.sourcePath))
      : '(bytes)';
    copiedAssets.push({ kind: 'font-asset', source, dest: asset.dest, bytes: asset.bytes.byteLength });
    fontAssetManifest.push({
      fileName: asset.fileName,
      gameId: asset.gameId,
      subpackage: asset.gameId,
      packagePath: asset.dest,
      bytes: asset.bytes.byteLength,
      sha256: sha256Hex(asset.bytes),
      source,
    });
  }
  if (plan.engineBundle) {
    writeTextFile(path.join(outDir, plan.engineBundle.dest), plan.engineBundle.code);
    written.push(plan.engineBundle.dest);
  }

  const air1Manifest = [];
  for (const { item, bytes } of loadedTemplates) {
    const binRel = `games/${item.gameId}/package.bin`;
    writeBytesFile(path.join(outDir, binRel), bytes);
    written.push(binRel);
    const entryRel = `games/${item.gameId}/game.js`;
    writeTextFile(path.join(outDir, entryRel), subpackageGameJs(item.gameId, Boolean(plan.engineBundle)));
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

  // M1460: machine-readable wasm manifest (additive). Lists every staged
  // wasm file with its package path / bytes / sha256; audit entries are
  // pinned to the canonical runtime paths. Declared-only wasm (no source)
  // is read back from the output directory after writing.
  const wasmFiles = [];
  for (const wasmAsset of plan.wasmAssets) {
    let bytes;
    if (wasmAsset.bytes) {
      bytes = wasmAsset.bytes;
    } else {
      bytes = fs.readFileSync(path.join(outDir, wasmAsset.dest));
    }
    const logicalName = wasmAsset.logicalName
      || (wasmAsset.dest === AUDIT_WASM_PACKAGE_PATHS.layout ? 'layout'
        : wasmAsset.dest === AUDIT_WASM_PACKAGE_PATHS.font ? 'font' : null);
    const entry = {
      logicalName,
      packagePath: wasmAsset.dest,
      dest: wasmAsset.dest,
      path: wasmAsset.dest,
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      source: wasmAsset.sourcePath
        ? toPosix(path.relative(path.resolve(options.cwd || process.cwd()), wasmAsset.sourcePath))
        : '(declared-only)',
      // Only assets build-wx staged itself (auditWasm:true set in plan)
      // carry the strict-placement flag; caller-supplied probe wasm keeps
      // historical sizing-only gating in build-wx's own package gate.
      auditWasm: wasmAsset.auditWasm === true,
    };
    wasmFiles.push(entry);
  }
  const legacyWasmPresent = written.some((p) => isLegacyTyporaWasmPath(p));

  const buildInfo = {
    schemaVersion: WX_BUILD_SCHEMA_VERSION,
    evidenceLayer: WX_BUILD_EVIDENCE_LAYER,
    outDir,
    appId: plan.appId,
    subpackages: manifest.subpackages,
    air1: air1Manifest,
    assets: copiedAssets,
    files: written,
    markerFile: WX_BUILD_MARKER_FILE,
    wasmFiles,
    fontAssets: fontAssetManifest,
    auditWasm: {
      stageAuditWasm: plan.stageAuditWasm === true,
      canonicalPaths: { ...AUDIT_WASM_PACKAGE_PATHS },
      legacyWasmBasename: LEGACY_TYPORA_WASM_BASENAME,
      legacyWasmPresent,
    },
  };
  if (plan.engineBundle) {
    buildInfo.engineBundle = {
      schemaVersion: plan.engineBundle.schemaVersion,
      evidenceLayer: plan.engineBundle.evidenceLayer,
      targetEcmaVersion: plan.engineBundle.targetEcmaVersion,
      dest: plan.engineBundle.dest,
      entry: plan.engineBundle.entryRel,
      bytes: plan.engineBundle.bytes,
      sha256: plan.engineBundle.sha256,
      moduleCount: plan.engineBundle.moduleCount,
      downgrades: plan.engineBundle.downgrades,
      modules: plan.engineBundle.modules,
    };
  }
  if (plan.probeFont) {
    buildInfo.probeFont = {
      variant: plan.probeFont,
      dest: plan.fontPath,
      bytes: plan.fontAsset.bytes.byteLength,
      sha256: crypto.createHash('sha256').update(plan.fontAsset.bytes).digest('hex'),
    };
  }
  if (plan.subpackageFont) {
    const sfSource = plan.subpackageFont.generated
      ? `(generated:${plan.subpackageFont.generated})`
      : toPosix(path.relative(path.resolve(options.cwd || process.cwd()), plan.subpackageFont.sourcePath));
    buildInfo.subpackageFont = {
      gameId: plan.subpackageFont.gameId,
      dest: plan.subpackageFont.dest,
      source: sfSource,
      bytes: plan.subpackageFont.bytes.byteLength,
      sha256: crypto.createHash('sha256').update(plan.subpackageFont.bytes).digest('hex'),
    };
    if (plan.subpackageFont.generated) buildInfo.subpackageFont.variant = plan.subpackageFont.generated;
  }

  // Fail-closed output assertion (M1460): legacy typora wasm must never be
  // staged by build-wx itself, regardless of gate options.
  if (legacyWasmPresent) {
    throw new WxBuildError(
      `legacy typora '${LEGACY_TYPORA_WASM_BASENAME}' was staged into the wx package; refusing to report success (tools-only artifact)`,
      'WX_BUILD_INVALID_WASM_URL',
    );
  }

  let gate = null;
  if (plan.runGate) {
    // M1460: build-wx's own gate verifies placement for entries it staged
    // itself (auditWasm:true on wasmFiles). Caller-supplied probe wasm at
    // canonical paths without the audit flag keeps historical sizing-only
    // gating; packages that declare audit wasm in game.json (or pass
    // --require-audit-wasm to the gate CLI) get the strict check.
    const requireAuditWasm = false;
    gate = runPackageGate({
      dir: outDir,
      requireAuditWasm,
      wasmManifestEntries: wasmFiles,
      auditWasmMinBytes: options.auditWasmMinBytes,
    });
    buildInfo.gatePass = gate.pass;
    buildInfo.gateExitCode = gate.exitCode;
    buildInfo.gateActual = gate.actual;
    // Surface main-vs-subpackage budgets incl. staged wasm/FontAsset bytes.
    buildInfo.packageBudgets = {
      mainBytes: gate.actual.mainBytes,
      mainLimitBytes: gate.limits.mainBytes,
      mainWarningBytes: gate.warningThresholds.mainHeadroomWarningBytes,
      totalBytes: gate.actual.totalBytes,
      totalLimitBytes: gate.limits.totalBytes,
      subpackages: (gate.actual.allSubpackages || []).map((s) => ({
        root: s.root,
        name: s.name,
        bytes: s.bytes,
        limitBytes: s.limitBytes,
        pass: s.pass,
      })),
      wasmBytes: wasmFiles.reduce((sum, f) => sum + f.bytes, 0),
      fontAssetBytes: fontAssetManifest.reduce((sum, f) => sum + f.bytes, 0),
    };
  }
  return { buildInfo, gate, outDir };
}

export function parseBuildWxArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError('argv must be an array');
  const options = {
    ir: [],
    templatesDir: null,
    outDir: null,
    gameId: null,
    appId: null,
    synthetic: false,
    noGate: false,
    force: false,
    help: false,
    wasmSource: null,
    wasmUrl: null,
    wasmSources: [],
    wasmUrls: [],
    fontSource: null,
    fontPath: null,
    probeFont: null,
    subpackageFontPath: null,
    subpackageFontSource: null,
    subpackageProbeFont: null,
    engineEntry: null,
    engineBundle: false,
  };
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
    if (flag === '--engine-bundle') {
      if (options.engineBundle !== false) throw new Error('option --engine-bundle may be specified only once');
      let value = null;
      if (eq > 0 && arg.startsWith('--')) value = arg.slice(eq + 1);
      else if (i + 1 < argv.length && typeof argv[i + 1] === 'string' && argv[i + 1] && !argv[i + 1].startsWith('--')) {
        value = argv[i + 1];
        i += 1;
      }
      if (value !== null && !value) throw new Error('option --engine-bundle requires a non-empty value when "=" is used');
      options.engineBundle = value === null ? true : value;
      continue;
    }
    if (flag === '--engine-entry') {
      if (options.engineEntry) throw new Error('option --engine-entry may be specified only once');
      let value;
      if (eq > 0 && arg.startsWith('--')) value = arg.slice(eq + 1);
      else { value = needValue(flag, i); i += 1; }
      if (!value || value.startsWith('--')) throw new Error(`option ${flag} requires a value`);
      options.engineEntry = value;
      continue;
    }
    if (flag === '--ir' || flag === '--templates' || flag === '--out' || flag === '--game' || flag === '--appid' || flag === '--wasm' || flag === '--wasm-out' || flag === '--font' || flag === '--font-out' || flag === '--probe-font' || flag === '--subpackage-font' || flag === '--subpackage-font-source' || flag === '--subpackage-probe-font') {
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
      } else if (flag === '--wasm') {
        // M425：--wasm 可重复（主包可同时带 audit_layout_kernel.wasm +
        // audit_font_shaper.wasm）；单 --wasm 语义与 M288 相同。
        options.wasmSources.push(value);
      } else if (flag === '--wasm-out') {
        // 与 --wasm 按出现顺序位置配对；仅声明包内预置路径（无 --wasm）时
        // 保留 M288 declared-only 语义。
        options.wasmUrls.push(value);
      } else if (flag === '--font') {
        if (options.fontSource) throw new Error('option --font may be specified only once');
        options.fontSource = value;
      } else if (flag === '--font-out') {
        if (options.fontPath) throw new Error('option --font-out may be specified only once');
        options.fontPath = value;
      } else if (flag === '--probe-font') {
        if (options.probeFont) throw new Error('option --probe-font may be specified only once');
        options.probeFont = value;
      } else if (flag === '--subpackage-font') {
        if (options.subpackageFontPath) throw new Error('option --subpackage-font may be specified only once');
        options.subpackageFontPath = value;
      } else if (flag === '--subpackage-font-source') {
        if (options.subpackageFontSource) throw new Error('option --subpackage-font-source may be specified only once');
        options.subpackageFontSource = value;
      } else if (flag === '--subpackage-probe-font') {
        if (options.subpackageProbeFont) throw new Error('option --subpackage-probe-font may be specified only once');
        options.subpackageProbeFont = value;
      }
      continue;
    }
    throw new Error(`unknown option: ${arg}`);
  }
  if (options.probeFont && options.fontSource) {
    throw new Error('option --probe-font cannot be combined with --font; use either the build-time generated probe font or a host font file');
  }
  // M482：分包字体选项组合在 CLI 解析期即给出 usage error（exit 2）；
  // planWxBuild 对直接调用方再做同语义的 WxBuildError 校验（纵深防御）。
  if (options.subpackageFontSource && options.subpackageProbeFont) {
    throw new Error('option --subpackage-probe-font cannot be combined with --subpackage-font-source; use either a host font file or the build-time generated minimal font');
  }
  if (options.subpackageFontSource && !options.subpackageFontPath) {
    throw new Error('option --subpackage-font-source requires --subpackage-font <games/<id>/fonts/<name>.ttf>');
  }
  if (options.subpackageProbeFont && !options.subpackageFontPath) {
    throw new Error('option --subpackage-probe-font requires --subpackage-font <games/<id>/fonts/<name>.ttf>');
  }
  if (options.subpackageFontPath && !options.subpackageFontSource && !options.subpackageProbeFont) {
    throw new Error('option --subpackage-font requires --subpackage-font-source <host.ttf> or --subpackage-probe-font minimal');
  }
  if (options.engineEntry && options.engineBundle !== false) {
    throw new Error('specify only one of --engine-entry and --engine-bundle');
  }
  if (options.wasmUrls.length > 0 && options.wasmSources.length > 0 && options.wasmUrls.length !== options.wasmSources.length) {
    throw new Error(`option --wasm-out must be given once per --wasm (got ${options.wasmUrls.length} destination(s) for ${options.wasmSources.length} source(s))`);
  }
  // M288 兼容字段：单 --wasm / --wasm-out 仍暴露字符串 wasmSource / wasmUrl；
  // 多值时以 wasmSources / wasmUrls 数组为准（wasmSource/wasmUrl 为 null）。
  if (options.wasmSources.length === 1) options.wasmSource = options.wasmSources[0];
  if (options.wasmUrls.length === 1) options.wasmUrl = options.wasmUrls[0];
  return options;
}

export function usageText() {
  return [
    'Usage:',
    '  node tools/wx-build/build-wx.mjs --ir <path.air1> [--game <id>] [--out <dir>] [--appid <id>] [--wasm <host.wasm[.br]> [--wasm-out <pkg.wasm[.br]>]]... [--font <host.ttf> | --probe-font minimal] [--font-out <pkg.ttf>] [--subpackage-font <games/<id>/fonts/<name>.ttf> (--subpackage-font-source <host.ttf> | --subpackage-probe-font minimal)] [--engine-entry <host.mjs> | --engine-bundle [<host.mjs>]] [--force]',
    '  node tools/wx-build/build-wx.mjs --templates <dir> [--out <dir>] [--force]',
    '  node tools/wx-build/build-wx.mjs --synthetic [--game <id>] [--out <dir>] [--force]',
    '',
    'project.config.json appid: --appid injects the given id verbatim.',
    'Default (no --appid) keeps the placeholder audit-wx-build and never',
    'forges a real mini-game appid. L3 simulator runs REQUIRE a real test',
    'mini-game appid: inject one with --appid (or rewrite the out/ copy)',
    'before opening in WeChat DevTools; the placeholder is rejected with',
    'APPID_ERROR. game.json never carries an empty workers key (the',
    'simulator rejects workers:"" with code 10009); workers is only written',
    "when explicitly given via options.workers (''/null are omitted; [] is",
    'rejected as a usage error).',
    '',
    'Probe assets (L3 launcher): --wasm <host-file> copies a host .wasm/.wasm.br',
    'file into the package (package path defaults to its basename; override',
    'with --wasm-out <package-path.wasm[.br]>). --wasm may be REPEATED: two',
    'assets (e.g. audit_layout_kernel.wasm + audit_font_shaper.wasm) are',
    'both placed at the main-package root and probed by the launcher; a',
    'single --wasm keeps the M288 semantics unchanged. --wasm-out pairs',
    'positionally with --wasm and must be given the same number of times',
    '(omitting --wasm-out uses each host basename).',
    '--font <host-file> likewise copies a host font file (default package',
    'path fonts/<basename>; override with --font-out <package-path>).',
    '--probe-font minimal (M478) is an opt-in build-time generated probe font:',
    'instead of copying a host font it deterministically generates a 400-byte',
    'minimal TrueType file in pure JS (zero third-party deps, empty glyf,',
    'cmap format 4, kern) and writes it to fonts/minimal.ttf (override the',
    'package path with --font-out <package-path>). It shares the --font',
    'package path guard, launcher FONT_PATH / wx.loadFont probe line and the',
    'buildInfo.assets kind "font" bytes record; no host font file is needed',
    'and no font binary is committed to the repo. Default is off (existing',
    '--font behavior unchanged); --probe-font and --font are mutually',
    'exclusive. Whether wx.loadFont (L3 simulator / L4 device) accepts the',
    'generated minimal TTF is not proven by this switch (unverified; needs',
    'L3/L4).',
    'Subpackage font (M482, docs/07 section 7.1): --subpackage-font',
    '<games/<id>/fonts/<name>.ttf> places one font file inside a declared',
    'subpackage directory. That is the only accepted package shape: the <id>',
    'must match a subpackage game id declared by --ir/--templates/--synthetic,',
    'and <name> must match [A-Za-z0-9][A-Za-z0-9._-]*.ttf (lowercase .ttf, no',
    'spaces, no extra directories). Supply the bytes with exactly one of',
    '--subpackage-font-source <host.ttf> (copied into the package) or',
    '--subpackage-probe-font minimal (deterministically generates the same',
    '400-byte minimal TTF as --probe-font minimal in pure JS, no host font).',
    'The launcher calls wx.loadFont("games/<id>/fonts/<name>.ttf") only at the',
    'end of the matching loadSubpackage success callback (never on failure and',
    'never before the subpackage loaded) and logs "[audit-wx-build] probe',
    'subpackage loadFont family=<family> path=<package-path> name=<id>"; the',
    'main-package --font / --probe-font / FONT_PATH / "probe loadFont family="',
    'line and the --font-out games/** rejection (WX_BUILD_INVALID_FONT_PATH) are',
    'unchanged. There is no declared-only mode for --subpackage-font (games/',
    'is cleaned on every rebuild, so an explicit source is required). Invalid',
    'paths, unknown/non-declared subpackage ids, non-.ttf names, traversal,',
    'reserved names and missing sources fail closed in planWxBuild before any',
    'write (the out directory is not created and a previous build is left',
    'untouched) with WX_BUILD_INVALID_SUBPACKAGE_FONT_PATH /',
    'WX_BUILD_INVALID_SUBPACKAGE_FONT_SOURCE /',
    'WX_BUILD_INVALID_SUBPACKAGE_PROBE_FONT /',
    'WX_BUILD_INVALID_SUBPACKAGE_FONT_CONFLICT. copiedAssets records',
    '{ kind: "font", source, dest, bytes } and buildInfo.subpackageFont records',
    'gameId/dest/source/bytes/sha256 (generated variants also record variant).',
    'Whether WeChat wx.loadFont (L3 simulator / L4 device) accepts a subpackage',
    'package path is not proven by this switch (unverified; needs L3/L4).',
    'Package destinations reject ".." segments, leading "/" or drive/scheme',
    'prefixes, trailing-space/dot segments, Windows reserved device names,',
    'and reserved targets colliding with generated entries (game.json,',
    'project.config.json, game.js, wx-build.marker.json, games/**,',
    'shared/**); the check runs in planWxBuild before any write, in both',
    'copy and declared-only modes. The',
    'launcher only calls WXWebAssembly.instantiate / wx.loadFont when the',
    'respective asset was placed in the package; without one it logs',
    '"probe wasm skipped"/"probe loadFont skipped" and never triggers a',
    'simulator ENOENT error line. A missing host asset file is rejected',
    'before anything is written. (Direct options: wasmSource/wasmSources,',
    'fontSource are host paths; wasmUrl/wasmUrls, fontPath are package',
    'destinations.)',
    '',
    'Engine bundle (M425): --engine-entry <host.mjs> statically bundles the',
    'ESM module graph into the main package at shared/audit-engine.js as a',
    'CommonJS-compatible ES2018 script (zero third-party deps; ??, optional',
    'chaining, optional catch binding and BigInt literals are lowered, and',
    'the output is re-parsed as ES2018). --engine-bundle [<host.mjs>] is an',
    'alias; without a path it uses the default entry',
    'tools/wx-build/engine-entry.mjs. Missing engine entry/imports, non-',
    'relative imports, dynamic import()/import.meta and unsupported',
    'post-ES2018 syntax fail closed in planWxBuild before any output is',
    'cleaned or written. Subpackage games/<id>/game.js lazily requires the',
    'shared bundle inside its factory when the bundle is present. M437: with',
    'an engine bundle the main-package launcher requires',
    'shared/audit-engine.js before loadSubpackage and calls the exported boot',
    'entry (bootWxAuditEngine: dual wasm package-path instantiate ->',
    'zero-template mountTree prewarm -> dispose/disposeAll), emitting the',
    'structured "[audit-wx-engine] boot prewarm ok bootPrewarmMs=...',
    'wasmLayoutMs=... wasmFontMs=... kernelEmptyStepMs=..." log line',
    '(docs/06 section 2.4.3; prewarm is disclosed separately and not counted',
    'in per-game mount sync timing). Boot/require-load/export failures fail',
    'closed with an error log and never print an "ok" line or load subpackages;',
    'a non-CommonJS host without require degrades to the legacy probe path with',
    'a skipped line (never an ok line). Without an engine bundle the launcher',
    'keeps the M288 probe-only path. M444: with an engine bundle the subpackage',
    'entry games/<id>/game.js exports a timed mount entry (mount / createGame)',
    'that calls the shared bundle withMountTiming (M431) for gameId, logging the',
    'syncMs/stage [audit-wx-engine] mount game=<id> ... line to console. M450: the',
    'timing options (factory, createGame and per-call overrides) also accept an',
    'optional renderer ({ renderFrame }) forwarded to withMountTiming; a successful',
    'renderFrame yields measured frameMs/frameMsStatus=measured/renderer=wired and',
    'the same log line prints frameMs=<n> frameMsStatus=measured, while an absent',
    'renderer keeps frameMs=null frameMsStatus=not-measured; invalid renderers,',
    'throwing renderFrame, forged frameMs keys and inconsistent frameMs records fail',
    'closed with ok:false and a mount failed line (never a misleading ok line). M459:',
    'with an engine bundle the subpackage factory also exposes mountEntries(entries,',
    'options) (factory and createGame) which creates the M454 mount pipeline',
    '(mountPipeline.createWxMountPipeline) and wraps its renderer facade with',
    'withMountTiming so renderFrame yields a measured frameMs from the same injected',
    'clock. It defaults to wx.createCanvas() and reads games/<id>/package.bin as the',
    'bundle when options.bundle is omitted; canvas/host/bundle/kernelSession/',
    'kernelExports/clock/log are injectable for tests. Missing canvas, WebGL2, engine',
    'pipeline API, bundle or kernel fails closed with a structured error and never a',
    'misleading ok line; existing M425/M437/M444 factory exports stay unchanged.',
    'M468: with an engine bundle the main-package launcher runs an L3 mount probe',
    'after boot prewarm ok + loadSubpackage success + "subpackage loaded" and before',
    'the legacy runProbe lines. It reads games/<id>/package.bin AIR1 bytes (only when',
    'SEC_TEMPLATES templateCount > 0; old minimal AIR1 packages or engine stubs without',
    'mountPipeline.createWxMountPipeline/withMountTiming are skipped silently so legacy',
    'launcher output stays unchanged), creates canvas via wx.createCanvas(), builds a',
    'pipeline with mountPipeline.createWxMountPipeline using the boot layoutExports as',
    'kernelExports, mounts one minimal entry for the first AIR1 template (air1T0), and',
    'wraps pipeline.renderer with withMountTiming so the measured frameMs comes from a',
    'real renderer.renderFrame call. Success prints one "[audit-wx-engine] mount',
    'game=<id> syncMs=<n> frameMs=<n> frameMsStatus=measured ..." line via console.log',
    'and disposes the pipeline; missing canvas/WebGL2/kernelExports, invalid template',
    'data, or a withMountTiming success outcome whose frameMs is not measured prints a',
    'structured "[audit-wx-engine] mount failed game=<id> code=<CODE> stage=null',
    'message=..." line via console.error (never a forged ok line) and never blocks the',
    'legacy probe lines that follow.',
    '',
    'Output layout (default out/wx-build/, gitignored):',
    '  game.json / project.config.json / game.js (main package launcher)',
    '  <wasm assets at main-package paths> (e.g. audit_layout_kernel.wasm,',
    '  audit_font_shaper.wasm)',
    '  shared/audit-engine.js (only with --engine-entry/--engine-bundle)',
    '  games/<id>/package.bin (AIR1 bytes, uncompressed) + games/<id>/game.js',
    '  games/<id>/fonts/<name>.ttf (only with --subpackage-font)',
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
      wasmSource: opts.wasmSource,
      wasmUrl: opts.wasmUrl,
      wasmSources: opts.wasmSources.length ? opts.wasmSources : undefined,
      wasmUrls: opts.wasmUrls.length ? opts.wasmUrls : undefined,
      fontSource: opts.fontSource,
      fontPath: opts.fontPath,
      probeFont: opts.probeFont || undefined,
      subpackageFontPath: opts.subpackageFontPath || undefined,
      subpackageFontSource: opts.subpackageFontSource || undefined,
      subpackageProbeFont: opts.subpackageProbeFont || undefined,
      engineEntry: opts.engineEntry || undefined,
      engineBundle: opts.engineBundle === false ? undefined : opts.engineBundle,
      outDir: opts.outDir || DEFAULT_OUT_DIR,
      force: opts.force === true,
      runGate: !opts.noGate,
    });
    stdout.write(`[wx-build] wrote ${buildInfo.files.length} file(s) to ${buildInfo.outDir}\n`);
    for (const f of buildInfo.air1) {
      stdout.write(`  air1 ${f.gameId}: ${f.bytes} B -> ${f.relPath} (source: ${f.source})\n`);
    }
    if (buildInfo.engineBundle) {
      const e = buildInfo.engineBundle;
      const dg = e.downgrades;
      stdout.write(`  engine bundle: ${e.dest} ${e.bytes} B sha256=${e.sha256} modules=${e.moduleCount} downgraded=??:${dg.nullishCoalescing}/?.:${dg.optionalChaining}/catch:${dg.optionalCatchBinding}/bigint:${dg.bigintLiteral}\n`);
      stdout.write(`  engine boot: launcher requires ./${e.dest} and runs zero-template boot prewarm before loadSubpackage (M437; bootPrewarmMs disclosed separately)\n`);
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
