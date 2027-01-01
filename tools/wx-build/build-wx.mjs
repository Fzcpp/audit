#!/usr/bin/env node
// audit wx 构建链路（纯 Node，无第三方依赖；Phase E M1491 AIR1 cutover）：
//
// 规范产物布局（单一生产布局，无新旧布局开关）：
// - 主包（根）：game.json + project.config.json + game.js（极小启动器，仅触发
//   wx.loadSubpackage，绝不携带多 MB 引擎 JS 或 wasm）+ wx-build.marker.json。
//   带引擎 bundle 时启动器按序加载 `audit-engine` 子包（根 game.js = 共享 AIR1
//   引擎 bundle，wx.loadSubpackage 成功时自动执行并把导出命名空间挂到全局槽
//   `__AUDIT_WX_AIR_ENGINE__`）、`audit-wasm` 子包（M186 单一统一核心
//   audit_core.wasm + audit_core.wasm.br 孪生 + 极小 game.js 占位），执行 AIR1
//   引擎级零模板 boot 预热（bootWxAuditEngine：经 wx-wasm-loader 的 audit-core
//   profile 单次实例化 ABI v5 统一核心（325 必需导出），plain 失败回退 .wasm.br，双缺失/
//   ABI 不符 fail-closed；不触碰模板/IR/旧 kernel 会话），随后才加载各游戏分包。
// - 每个游戏分包 games/<id>/：package.bin（AIR1 容器原样入包，不压缩/不 JSON 化）
//   + game.js（AIR1 薄工厂：从全局槽惰性取引擎，不跨分包 require，顶层零副作用）
//   + template.html（烘焙 HTML 文档，与 Web 同一文档树契约；synthetic 构建生成
//   确定性夹具，或用 --template-html <host.html> 提供；非 synthetic 未提供时
//   不入包，bootGame fail-closed WX_ENTRY_TEMPLATE_REQUIRED）
//   + Phase F 预烘焙 rules.apr1（APR1 规则表字节，自动由模板 / --site 站点 /
//   显式 options.precompiledRules 烘焙）+ keyframes.json（@keyframes 旁路，
//   保证切到预编译规则后动画不静默丢失；bootGame 缺产物 fail-closed）
//   + 可选字体资产（--subpackage-font / FontAsset）。
// - 主包字体（--font / --probe-font minimal -> fonts/*）与分包字体（--subpackage-font）
//   保留探针/资产语义。wasm 采用严格规范 staging 白名单（M326）：build-wx 只会产出
//   统一核心对 audit-wasm/audit_core.wasm + audit-wasm/audit_core.wasm.br，来源为
//   crates/audit-core/dist 或显式核心覆盖（auditWasmOverrides / coreWasmPath /
//   coreBrWasmPath）；--wasm 仅可指向 audit_core.wasm[.br] 且 --wasm-out 必须匹配
//   规范路径，任何其他 wasm source/dest/wasmUrl 一律 fail-closed 拒绝
//   （WX_BUILD_INVALID_WASM_URL）。plan 阶段校验探针 ABI exports（ABI 5 唯一 325 必需
//   / 325 允许）/ 0 imports / core ABI / br 孪生逐字节一致。
// - 默认（唯一真实构建，M341）：始终打包引擎 bundle（默认入口
//   tools/wx-build/engine-entry.mjs；也可 --engine-entry/--engine-bundle 指定）
//   并强制 stage 规范统一核心对；不允许无 wasm 的真实构建。探针-only 构建
//   （无引擎 bundle、无 wasm staging、桩子包工厂、纯探针启动器）已从生产默认
//   退役，只保留在显式证据/测试开关 options.probeOnly / --probe-only 之下。
// - 带引擎 bundle 时游戏分包加载成功回调里经 engine.createWxEntry(...).bootGame()
//   走共享 AIR1 单文档树栈（读取 bakery template.html + 可选包内字体），渲染首帧并
//   输出 `[audit-wx-engine] air boot ok game=<id> drawCalls=... stack=air1`，失败
//   输出结构化 air boot failed 行（绝不伪造 ok，且不阻断后续 legacy [audit-wx-build]
//   探针行）。--probe-only 证据/测试构建走纯探针启动器（不含引擎 boot 接线）。
// - 引擎 bundle（--engine-entry <host.mjs> / --engine-bundle [<host.mjs>]，默认入口
//   tools/wx-build/engine-entry.mjs）：plan 阶段静态打包为 ES2018/CommonJS，
//   写到 audit-engine/game.js 并挂全局槽；入口/相对导入缺失、非相对导入、动态
//   import、残留非 ES2018 语法一律 fail-closed（不清理旧产物、不写半成品）。
//   engine-entry 仅导出 AIR1 wx 引擎面（createWxAirBoot / wx-air-host / wx-air-font /
//   wx-wasm-loader / wx-entry 包装 / AIR1 预热）；旧 mount/LK2 运行链导出已按蓝图
//   §6.5 删除。
// - 模板数据来源（互斥）：--ir <path.air1>、--templates <dir> 下 *.air1（按文件名
//   排序）、或 --synthetic 最小合法夹具。
// - 资产路径守卫（plan 阶段、clean/写文件之前 fail-closed）：目标路径拒绝 .. 段、
//   绝对前缀、盘符/scheme、尾随空格/点段、Windows 保留设备名段以及与生成条目
//   （game.json/project.config.json/game.js/wx-build.marker.json/games/** /
//   audit-engine/** / shared/**）冲突的保留目标；wasm 目标额外受规范白名单约束
//   （仅 audit-wasm/audit_core.wasm[.br]）。
// - 构建完成后以 fail 级语义调用 wx-package-gate（runPackageGate）核验产物：
//   主包 ≤4 MiB（3.8 MiB 警戒）、独立分包 ≤4 MiB、普通分包无自设上限（仅总包
//   ≤30 MiB 约束，ADR-029）、audit wasm 位于 audit-wasm 子包规范路径且尺寸/清单
//   sha 匹配、规范路径之外的 wasm 一律禁止、FontAsset 仅分包；任一失败
//   非零退出（绝不 warn 放行）。包体门阈值（DEFAULT_LIMITS）永不在此放宽。
//
// 产物默认写 out/wx-build/（gitignored，见 .gitignore）。
// 证据层级：L1-static-file-bytes-only（package-gate 口径）——仅证明字节归属与
// 尺寸门/语法门，不证明 L3 模拟器/L4 真机分包加载（docs/07 §8.2）。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { brotliDecompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

import { buildContainer, buildStringsSection, openContainer, SEC_ENV_BIND, SEC_STRINGS } from './air1-container.mjs';
import {
  PROBE_LOG_PREFIX,
  WASM_URL_RE,
  WX_ENTRY_AUDIT_CORE_WASM_PATHS,
  WX_ENTRY_AUDIT_ENGINE_SUBPACKAGE,
  WX_ENTRY_AUDIT_WASM_SUBPACKAGE,
  WX_ENTRY_DEFAULT_CORE_WASM_PATH,
  WX_ENTRY_DEFAULT_FONT_ASSET_PATH,
  WX_ENTRY_DEFAULT_FONT_FAMILY,
  WX_ENTRY_DEFAULT_KEYFRAMES_PATH,
  WX_ENTRY_DEFAULT_RULES_PATH,
  WX_ENTRY_DEFAULT_TEMPLATE_PATH,
  WX_ENTRY_ENGINE_GLOBAL_KEY,
  WX_ENTRY_KEYFRAMES_FORMAT,
} from '../../src/platform/wx/wx-entry.mjs';
import {
  AUDIT_CORE_EXPORTS,
  AUDIT_CORE_REQUIRED_EXPORTS,
  WX_WASM_CORE_ABI_VERSION,
  WX_WASM_CORE_CAPABILITY_MASK,
  WX_WASM_CORE_PROFILE,
  WX_WASM_CORE_REQUIRED_CAPABILITY_MASK,
  WX_WASM_CORE_SUPPORTED_ABI_VERSIONS,
} from '../../src/platform/wx/wx-wasm-loader.mjs';
import {
  bakeCssTextsToPrecompiledTable,
  bakeGameSiteRulesSync,
  scanHtmlCssSources,
} from '../air-compiler/bake-rules.mjs';
import { decodePrecompiledRules } from '../air-compiler/precompiled-rules.mjs';
import {
  DEFAULT_FAF1_KERN_SCOPE,
  DEFAULT_FAF1_KERN_TOP_N,
  FAF1_BAKE_VERSION,
  bakeFontAssetSync,
} from '../font-asset-bake/bake-font-asset.mjs';
import {
  codePointInIntervals,
  decodeFontAsset,
} from '../font-asset-bake/font-asset-format.mjs';
import {
  extractCharsetFromSite,
  normalizeCharset,
  unionCharsets,
} from '../air-font-bake/charset.mjs';
import { runPackageGate } from '../wx-package-gate/package-gate.mjs';
import {
  ENGINE_BUNDLE_GLOBAL_KEY,
  ENGINE_BUNDLE_PACKAGE_PATH,
  ENGINE_BUNDLE_SUBPACKAGE_NAME,
  ENGINE_BUNDLE_SUBPACKAGE_ROOT,
  EngineBundleError,
  bundleEngine,
} from './engine-bundle.mjs';
import { PROBE_FONT_VARIANTS, buildProbeFont } from './minimal-font.mjs';

export const WX_BUILD_SCHEMA_VERSION = 'audit-wx-build/1';
export const WX_BUILD_EVIDENCE_LAYER = 'L1-static-file-bytes-only';
export const WX_BUILD_ENGINE_BUNDLE_PATH = ENGINE_BUNDLE_PACKAGE_PATH;
export const WX_BUILD_ENGINE_SUBPACKAGE = Object.freeze({
  name: ENGINE_BUNDLE_SUBPACKAGE_NAME,
  root: ENGINE_BUNDLE_SUBPACKAGE_ROOT,
});
export const WX_BUILD_WASM_SUBPACKAGE = Object.freeze({
  name: WX_ENTRY_AUDIT_WASM_SUBPACKAGE,
  root: WX_ENTRY_AUDIT_WASM_SUBPACKAGE,
});
export const WX_BUILD_AIR_FONT_FAMILY = WX_ENTRY_DEFAULT_FONT_FAMILY;
export const WX_BUILD_AIR_CORE_WASM_PATH = WX_ENTRY_DEFAULT_CORE_WASM_PATH;
export const WX_BUILD_AIR_TEMPLATE_PATH = WX_ENTRY_DEFAULT_TEMPLATE_PATH;
export const WX_BUILD_AIR_RULES_PATH = WX_ENTRY_DEFAULT_RULES_PATH;
export const WX_BUILD_AIR_KEYFRAMES_PATH = WX_ENTRY_DEFAULT_KEYFRAMES_PATH;
export const WX_BUILD_AIR_FONT_ASSET_PATH = WX_ENTRY_DEFAULT_FONT_ASSET_PATH;
export const WX_BUILD_AIR_KEYFRAMES_FORMAT = WX_ENTRY_KEYFRAMES_FORMAT;
export const WX_BUILD_ENGINE_GLOBAL_KEY = ENGINE_BUNDLE_GLOBAL_KEY;
export const WX_BUILD_DEFAULT_ENGINE_ENTRY = 'tools/wx-build/engine-entry.mjs';

// L3 探针在模拟器中必须保持最小面：默认绝不伪造真实 appid（仅占位值
// audit-wx-build，真实测试号由调用方经 --appid / options.appid 注入），
// game.json 默认不写空 workers 键（模拟器 code 10009，M286 实测，B2）。
export const WX_BUILD_DEFAULT_APPID = 'audit-wx-build';
export const DEFAULT_OUT_DIR = 'out/wx-build';

// M326 canonical audit wasm staging allowlist: the single unified persistent
// core (`crates/audit-core/dist/audit_core.wasm` + its committed brotli
// twin `audit_core.wasm.br`) at the runtime loader paths
// (`WX_ENTRY_AUDIT_CORE_WASM_PATHS`), or an explicit core override, is the
// ONLY wasm build-wx stages. Any other wasm source / destination / wasmUrl is
// rejected fail-closed; there are no per-legacy-name lists.
export const WX_BUILD_AUDIT_CORE_WASM_PATHS = WX_ENTRY_AUDIT_CORE_WASM_PATHS;

const AUDIT_CORE_DIST = Object.freeze({
  logicalName: 'core',
  packagePath: WX_ENTRY_AUDIT_CORE_WASM_PATHS.core,
  packageBrPath: WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr,
  // M446/M485: the default unified core is the ABI 5 artifact built from
  // crates/audit-core default features (abi 5, caps 0x7ffffffe; 325 exports total
  // = 325 allowed = 325 required: 324 functions + memory, 0 linker globals).
  distRel: ['crates', 'audit-core', 'dist', 'audit_core.wasm'],
  distBrRel: ['crates', 'audit-core', 'dist', 'audit_core.wasm.br'],
});

export function auditCoreDistWasmPath(kind = 'wasm') {
  const rel = kind === 'br' ? AUDIT_CORE_DIST.distBrRel : AUDIT_CORE_DIST.distRel;
  if (kind !== 'wasm' && kind !== 'br') {
    throw new WxBuildError(`unknown audit core artifact kind "${String(kind)}" (expected wasm/br)`, 'WX_BUILD_INVALID_AUDIT_WASM');
  }
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', ...rel);
}

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

const GAME_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

// P2-1（R2 评审）：--out 路径守卫。历史教训是无校验 rmSync 全目录删除曾
// 清空过传入目录；现改为 (1) 拒绝 outDir === cwd、文件系统根，(2) 拒绝
// outDir 为 cwd 或任一输入路径的祖先目录，(3) 对已存在非空且无 wx-build
// 标记的 outDir 拒绝（需显式 --force），(4) 清理只删固定已知生成项
// （game.json/project.config.json/game.js/games/），绝不递归删除用户目录本体。
export const WX_BUILD_MARKER_FILE = 'wx-build.marker.json';
export const WX_BUILD_MARKER_SCHEMA = 'audit-wx-build-out/1';
export const WX_BUILD_RESERVED_SUBPACKAGES = Object.freeze([
  WX_ENTRY_AUDIT_ENGINE_SUBPACKAGE,
  WX_ENTRY_AUDIT_WASM_SUBPACKAGE,
]);
export const WX_BUILD_KNOWN_GENERATED = Object.freeze([
  'game.json',
  'project.config.json',
  'game.js',
  'games',
  ENGINE_BUNDLE_SUBPACKAGE_ROOT,
  WX_ENTRY_AUDIT_WASM_SUBPACKAGE,
  'shared',
]);
// M58 build hot-path: prebuilt lowercase lookup sets for the two collision
// guards below (assertSafePackageRelPath / validateWasmUrl). Previously each
// call re-lowercased the frozen lists and rescanned them; these are derived
// once at module load from the same frozen sources, so membership results
// are identical (including the canonical-paths error message order).
const WX_BUILD_KNOWN_GENERATED_LOWER = new Set(
  WX_BUILD_KNOWN_GENERATED.map((name) => name.toLowerCase()),
);
// M326 strict canonical wasm staging allowlist: the only wasm package paths
// build-wx stages are the canonical unified core pair; any other wasm source /
// destination / wasmUrl is rejected fail-closed. CANONICAL_AUDIT_WASM_PATH_SET
// is kept as the prebuilt lowercase lookup set (M58 hot-path).
const CANONICAL_AUDIT_WASM_PATHS_LOWER = [
  WX_ENTRY_AUDIT_CORE_WASM_PATHS.core.toLowerCase(),
  WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr.toLowerCase(),
];
const CANONICAL_AUDIT_WASM_PATH_SET = new Set(CANONICAL_AUDIT_WASM_PATHS_LOWER);
const CANONICAL_AUDIT_WASM_PATH_BY_LOWER = new Map([
  [WX_ENTRY_AUDIT_CORE_WASM_PATHS.core.toLowerCase(), WX_ENTRY_AUDIT_CORE_WASM_PATHS.core],
  [WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr.toLowerCase(), WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr],
]);
const CANONICAL_AUDIT_WASM_SOURCE_MAP = new Map([
  [path.posix.basename(WX_ENTRY_AUDIT_CORE_WASM_PATHS.core), { dest: WX_ENTRY_AUDIT_CORE_WASM_PATHS.core, logicalName: 'core', br: false }],
  [path.posix.basename(WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr), { dest: WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr, logicalName: 'core-br', br: true }],
]);
const AUDIT_CORE_ALLOWED_EXPORTS = new Set(AUDIT_CORE_EXPORTS);

// M485 (S5-7b): the audit-core build contract is ABI 5 only (dist, the
// M446 default staged artifact): 325 required / 325 allowed exports, caps
// known+required 0x7ffffffe. ABI 4 and older cores fail closed on the
// export surface and the air_core_abi_version() probe.
const AUDIT_CORE_ABI_CONTRACT = Object.freeze({
  profile: WX_WASM_CORE_PROFILE,
  requiredExports: AUDIT_CORE_REQUIRED_EXPORTS,
  allowedExports: AUDIT_CORE_ALLOWED_EXPORTS,
  allowedCount: AUDIT_CORE_EXPORTS.length,
  knownMask: WX_WASM_CORE_CAPABILITY_MASK,
  requiredMask: WX_WASM_CORE_REQUIRED_CAPABILITY_MASK,
});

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
  if (WX_BUILD_RESERVED_SUBPACKAGES.includes(id)) {
    throw new WxBuildError(`${label}: game id "${id}" is reserved for the generated ${id} subpackage`, 'WX_BUILD_INVALID_GAME_ID');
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
  // M58: validate the freshly-read buffer in place (openContainer only reads;
  // asUint8Array returns the same view for Uint8Array input) and return the
  // single owned copy. Previously the validation input was an extra
  // bytes.slice() copy of the whole template, doubling peak memory for no
  // isolation gain (the returned copy was already separate).
  validateAir1Bytes(bytes, label);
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
    || WX_BUILD_KNOWN_GENERATED_LOWER.has(lower)
    || lower.startsWith('games/')
    || lower === 'shared'
    || lower.startsWith('shared/')
    || lower === ENGINE_BUNDLE_SUBPACKAGE_ROOT
    || lower.startsWith(`${ENGINE_BUNDLE_SUBPACKAGE_ROOT}/`)
  ) {
    throw new WxBuildError(`${label}: invalid package-relative path "${raw}" (destination collides with a generated package entry (game.json / project.config.json / game.js / wx-build.marker.json / games/** / ${ENGINE_BUNDLE_SUBPACKAGE_ROOT}/** / shared/**))`, code);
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
  const lower = clean.toLowerCase();
  if (!CANONICAL_AUDIT_WASM_PATH_SET.has(lower)) {
    throw new WxBuildError(
      `options.wasmUrl "${wasmUrl}" is not allowed: only the canonical audit wasm paths ${CANONICAL_AUDIT_WASM_PATHS_LOWER.join(', ')} are allowed`,
      'WX_BUILD_INVALID_WASM_URL',
    );
  }
  return CANONICAL_AUDIT_WASM_PATH_BY_LOWER.get(lower);
}

export function validateFontPath(fontPath) {
  if (fontPath === undefined || fontPath === null || fontPath === '') return null;
  if (typeof fontPath !== 'string') {
    throw new WxBuildError(`options.fontPath must be a string package path, got "${String(fontPath)}"`, 'WX_BUILD_INVALID_FONT_PATH');
  }
  const clean = assertSafePackageRelPath(fontPath, 'options.fontPath', 'WX_BUILD_INVALID_FONT_PATH');
  const lower = clean.toLowerCase();
  if (lower === WX_ENTRY_AUDIT_WASM_SUBPACKAGE || lower.startsWith(`${WX_ENTRY_AUDIT_WASM_SUBPACKAGE}/`)) {
    throw new WxBuildError(`options.fontPath: invalid package-relative path "${fontPath}" (destination collides with the generated ${WX_ENTRY_AUDIT_WASM_SUBPACKAGE} wasm subpackage)`, 'WX_BUILD_INVALID_FONT_PATH');
  }
  return clean;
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

// Phase E: baked HTML template for the AIR1 single VirtualDocument tree.
// The wx package ships plain UTF-8 HTML (`games/<id>/template.html`) next to
// the AIR1 `package.bin` container; wx-entry bootGame reads that file and
// hands it to createWxAirBoot({ html }) — the exact same document contract as
// Web boot (no legacy mountir/LK2 template runtime). Sources are mutually
// exclusive: inline `templateHtml` (API), host file `templateHtmlSource`
// (`--template-html <host.html>`), or the deterministic synthetic fixture
// template for `--synthetic` builds. Non-synthetic builds without an explicit
// template ship no template.html (bootGame fails closed with
// WX_ENTRY_TEMPLATE_REQUIRED).
export function buildSyntheticAirTemplateHtml() {
  return [
    '<html><head><style>',
    `html, body { margin: 0; padding: 0; width: 100%; height: 100%; }`,
    `#audit-card { display: flex; flex-direction: column; gap: 8px; width: 100%; height: 140px; background: #223344; border-radius: 12px; font-family: ${WX_ENTRY_DEFAULT_FONT_FAMILY}; font-size: 16px; color: #ffffff; }`,
    `#audit-title { width: 160px; height: 32px; background: #112233; color: #ffffff; }`,
    '</style></head><body>',
    '<div id="audit-card"><span id="audit-title">AUDIT AIR1</span></div>',
    '</body></html>',
    '',
  ].join('\n');
}

function resolveTemplateHtmlAsset(options, templates, cwdAbs) {
  const hasInline = options.templateHtml !== undefined && options.templateHtml !== null;
  const hasSource = options.templateHtmlSource !== undefined && options.templateHtmlSource !== null;
  if (hasInline && hasSource) {
    throw new WxBuildError(
      'options.templateHtml (inline) and options.templateHtmlSource (--template-html) cannot be combined; use exactly one template source',
      'WX_BUILD_INVALID_TEMPLATE_HTML',
    );
  }
  if (hasInline) {
    if (typeof options.templateHtml !== 'string' || options.templateHtml.trim().length === 0) {
      throw new WxBuildError('options.templateHtml must be a non-empty HTML string', 'WX_BUILD_INVALID_TEMPLATE_HTML');
    }
    return { bytes: Buffer.from(options.templateHtml, 'utf8'), source: '(inline)', sourcePath: null };
  }
  if (hasSource) {
    if (typeof options.templateHtmlSource !== 'string' || !options.templateHtmlSource.trim()) {
      throw new WxBuildError('options.templateHtmlSource (--template-html) must be a non-empty host path', 'WX_BUILD_INVALID_TEMPLATE_HTML');
    }
    const { abs, bytes } = loadHostAssetBytes(options.templateHtmlSource, cwdAbs, 'options.templateHtmlSource (--template-html)');
    return { bytes, source: toPosix(path.relative(cwdAbs, abs)), sourcePath: abs };
  }
  if (options.synthetic === true) {
    return {
      bytes: Buffer.from(buildSyntheticAirTemplateHtml(), 'utf8'),
      source: '(generated:synthetic)',
      sourcePath: null,
    };
  }
  return null;
}

// M482：--subpackage-font 解析（plan 阶段）。目标路径必须通过受控形态守卫
// （games/<id>/fonts/<name>.ttf 且 <id> 已声明）；字节来源恰好是
// --subpackage-font-source（宿主文件拷入）或 --subpackage-probe-font minimal
// （构建期纯 JS 生成）之一。两者都没有/同时给出/来源缺路径都在写盘与
// clean 之前 fail-closed，非法输入不创建输出目录、旧产物原样保留。
// 与主包 --font/--font-out 不同，这里不提供 declared-only 预置模式：
// games/ 是 build-wx 的已知生成目录（WX_BUILD_KNOWN_GENERATED），每次重建都会
// 被 clean；要求显式来源可避免预置文件被静默删除且 copiedAssets 永远有来源。
// Phase F: precompiled APR1 rule table + @keyframes JSON sidecar for each game
// subpackage (`games/<id>/rules.apr1` + `games/<id>/keyframes.json`). The
// runtime wx-entry bootGame reads both fail-closed (missing rules never fall
// back to CSS text compilation; @keyframes must never be silently dropped).
// Sources, in precedence order:
//   1. options.siteDir (--site <dir>): static game site baked through
//      tools/air-compiler/bake-rules.mjs bakeGameSiteRulesSync (inline <style>
//      + local <link rel=stylesheet> in document order; diagnostics recorded).
//   2. options.precompiledRules bytes (+ optional options.keyframes blocks):
//      explicit build-option input, validated with the APR1 decoder.
//   3. the resolved template HTML: host templateHtmlSource bakes its directory
//      entry; inline/synthetic HTML bakes its inline <style> texts (external
//      links require options.siteDir and fail closed otherwise).
//   4. no template/site/rules -> no artifact (probe-only builds without template/rules).
function normalizeSidecarKeyframes(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new WxBuildError('options.keyframes must be an array of { name, frames } blocks', 'WX_BUILD_INVALID_PRECOMPILED_RULES');
  }
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const block = raw[i];
    if (!block || typeof block !== 'object' || Array.isArray(block)
      || typeof block.name !== 'string' || !block.name.trim()
      || !Array.isArray(block.frames) || block.frames.length === 0) {
      throw new WxBuildError(`options.keyframes[${i}] must be { name, frames: [{ offset, declarations }] }`, 'WX_BUILD_INVALID_PRECOMPILED_RULES');
    }
    const frames = block.frames.map((frame, j) => {
      const valid = frame && typeof frame === 'object' && !Array.isArray(frame)
        && typeof frame.offset === 'number' && Number.isFinite(frame.offset)
        && frame.offset >= 0 && frame.offset <= 1
        && frame.declarations && typeof frame.declarations === 'object' && !Array.isArray(frame.declarations)
        && Object.keys(frame.declarations).length > 0
        && Object.keys(frame.declarations).every((prop) => prop.length > 0 && typeof frame.declarations[prop] === 'string');
      if (!valid) {
        throw new WxBuildError(`options.keyframes[${i}].frames[${j}] must be { offset: 0..1, declarations: { prop: string } }`, 'WX_BUILD_INVALID_PRECOMPILED_RULES');
      }
      return { offset: frame.offset, declarations: { ...frame.declarations } };
    });
    out.push({ name: block.name, frames });
  }
  return out;
}

function resolvePrebakedRulesAsset(options, templates, templateHtmlAsset, cwdAbs) {
  const hasSiteDir = options.siteDir !== undefined && options.siteDir !== null;
  const hasPrecompiledRules = options.precompiledRules !== undefined && options.precompiledRules !== null;
  const hasKeyframesOption = options.keyframes !== undefined && options.keyframes !== null;
  if (hasSiteDir && hasPrecompiledRules) {
    throw new WxBuildError(
      'options.siteDir (--site) and options.precompiledRules cannot be combined; use exactly one precompiled-rules source',
      'WX_BUILD_INVALID_PRECOMPILED_RULES',
    );
  }
  let source = null;
  let inputPath = null;
  let baked = null;
  if (hasSiteDir) {
    if (typeof options.siteDir !== 'string' || !options.siteDir.trim()) {
      throw new WxBuildError('options.siteDir (--site) must be a non-empty site directory path', 'WX_BUILD_INVALID_PRECOMPILED_RULES');
    }
    const siteAbs = path.resolve(cwdAbs, options.siteDir);
    try {
      baked = bakeGameSiteRulesSync({
        siteDir: siteAbs,
        entryHtml: typeof options.rulesEntryHtml === 'string' && options.rulesEntryHtml.trim() ? options.rulesEntryHtml.trim() : undefined,
      });
    } catch (e) {
      throw new WxBuildError(
        `options.siteDir (--site) "${options.siteDir}": failed to bake precompiled rules: ${e && e.message ? e.message : String(e)}`,
        'WX_BUILD_INVALID_PRECOMPILED_RULES',
      );
    }
    source = `site:${toPosix(path.relative(cwdAbs, baked.siteDir)) || '.'}`;
    inputPath = baked.entryPath;
  } else if (hasPrecompiledRules) {
    const raw = options.precompiledRules;
    let bytes;
    if (raw instanceof Uint8Array) bytes = Buffer.from(raw);
    else if (raw instanceof ArrayBuffer) bytes = Buffer.from(new Uint8Array(raw));
    else {
      throw new WxBuildError(
        'options.precompiledRules must be APR1 Uint8Array/Buffer/ArrayBuffer bytes',
        'WX_BUILD_INVALID_PRECOMPILED_RULES',
      );
    }
    let table;
    try {
      table = decodePrecompiledRules(new Uint8Array(bytes));
    } catch (e) {
      throw new WxBuildError(
        `options.precompiledRules is not a valid APR1 table: ${e && e.message ? e.message : String(e)}`,
        'WX_BUILD_INVALID_PRECOMPILED_RULES',
      );
    }
    const diagnostics = Array.isArray(table.diagnostics) ? table.diagnostics : [];
    const keyframes = normalizeSidecarKeyframes(options.keyframes);
    baked = {
      bytes: new Uint8Array(bytes),
      ruleCount: table.rules.length,
      skippedCount: diagnostics.length,
      diagnostics,
      keyframes,
      sourceCssSha256: null,
    };
    source = '(options.precompiledRules)';
  } else if (templateHtmlAsset) {
    if (templateHtmlAsset.sourcePath) {
      const dir = path.dirname(templateHtmlAsset.sourcePath);
      try {
        baked = bakeGameSiteRulesSync({ siteDir: dir, entryHtml: path.basename(templateHtmlAsset.sourcePath) });
      } catch (e) {
        throw new WxBuildError(
          `templateHtmlSource "${toPosix(path.relative(cwdAbs, templateHtmlAsset.sourcePath))}": failed to bake precompiled rules: ${e && e.message ? e.message : String(e)}`,
          'WX_BUILD_INVALID_PRECOMPILED_RULES',
        );
      }
      source = `template:${toPosix(path.relative(cwdAbs, templateHtmlAsset.sourcePath))}`;
      inputPath = templateHtmlAsset.sourcePath;
    } else {
      const html = Buffer.from(templateHtmlAsset.bytes).toString('utf8');
      const scanned = scanHtmlCssSources(html);
      const external = scanned.find((entry) => entry.kind === 'external');
      if (external) {
        throw new WxBuildError(
          `inline templateHtml references external stylesheet "${external.href}" that cannot be resolved offline; pass options.siteDir (--site <dir>) so relative stylesheets are baked into rules.apr1`,
          'WX_BUILD_INVALID_PRECOMPILED_RULES',
        );
      }
      const cssTexts = scanned
        .filter((entry) => entry.kind === 'inline' && entry.text.trim())
        .map((entry) => entry.text);
      baked = bakeCssTextsToPrecompiledTable(cssTexts);
      source = templateHtmlAsset.source;
    }
  } else if (hasKeyframesOption) {
    throw new WxBuildError(
      'options.keyframes requires options.precompiledRules, options.siteDir (--site), or a template source to pair with',
      'WX_BUILD_INVALID_PRECOMPILED_RULES',
    );
  } else {
    return null;
  }
  const sourceCssSha256 = baked.sourceCssSha256
    || (baked.manifest && typeof baked.manifest.sourceCssSha256 === 'string' ? baked.manifest.sourceCssSha256 : null)
    || null;
  const keyframes = Array.isArray(baked.keyframes) ? baked.keyframes : [];
  const keyframesDoc = {
    format: WX_ENTRY_KEYFRAMES_FORMAT,
    version: 1,
    sourceCssSha256,
    keyframes,
  };
  const keyframesBytes = Buffer.from(`${JSON.stringify(keyframesDoc, null, 2)}\n`, 'utf8');
  const rulesBytes = Buffer.from(baked.bytes);
  const diagnostics = Array.isArray(baked.diagnostics) ? baked.diagnostics : [];
  return {
    format: 'APR1',
    formatVersion: 1,
    bytes: rulesBytes,
    sha256: sha256Hex(rulesBytes),
    ruleCount: baked.ruleCount,
    skippedCount: diagnostics.length,
    diagnosticsCount: diagnostics.length,
    diagnostics,
    sourceCssSha256,
    keyframes,
    keyframesCount: keyframes.length,
    keyframesBytes,
    keyframesSha256: sha256Hex(keyframesBytes),
    keyframesFormat: WX_ENTRY_KEYFRAMES_FORMAT,
    source,
    inputPath,
  };
}

// Phase F F-4: build-time FontAsset (FAF1) baking. A host TTF font source
// (subpackageFontSource or main fontSource) plus a siteDir charset source
// (extractCharsetFromSite: static text + printable ASCII, control chars
// excluded) bakes an FAF1 asset whose advances/kerns/metrics are measured by
// the real shaper wasm (never guessed). Explicit fontAssetBake:true also
// allows deriving the charset from the template HTML when no siteDir is given.
// Missing glyph coverage or bake/shaper failures fail the build closed.
function resolveBakedFontAsset(options, templates, mainFontAsset, subpackageFont, templateHtmlAsset, cwdAbs) {
  if (options.fontAssetBake === false) return null;
  if (!Array.isArray(templates) || templates.length === 0) return null;
  let fontSource = null;
  let targetGameIds = null;
  if (subpackageFont && subpackageFont.sourcePath) {
    fontSource = {
      absPath: subpackageFont.sourcePath,
      relPath: toPosix(path.relative(cwdAbs, subpackageFont.sourcePath)),
      kind: 'subpackageFontSource',
    };
    targetGameIds = [subpackageFont.gameId];
  } else if (mainFontAsset && mainFontAsset.sourcePath) {
    fontSource = {
      absPath: mainFontAsset.sourcePath,
      relPath: toPosix(path.relative(cwdAbs, mainFontAsset.sourcePath)),
      kind: 'fontSource',
    };
    targetGameIds = templates.map((t) => t.gameId);
  }
  if (!fontSource) {
    if (options.fontAssetBake === true) {
      throw new WxBuildError(
        'options.fontAssetBake requires a host font source (options.subpackageFontSource/--subpackage-font-source or options.fontSource/--font)',
        'WX_BUILD_INVALID_FONT_ASSET',
      );
    }
    return null;
  }
  const hasSiteDir = options.siteDir !== undefined && options.siteDir !== null;
  if (!hasSiteDir && options.fontAssetBake !== true) return null;
  let baseCodePoints;
  let charsetSource;
  let siteDirPath = null;
  if (hasSiteDir) {
    if (typeof options.siteDir !== 'string' || !options.siteDir.trim()) {
      throw new WxBuildError('options.siteDir (--site) must be a non-empty site directory path', 'WX_BUILD_INVALID_FONT_ASSET');
    }
    siteDirPath = path.resolve(cwdAbs, options.siteDir);
    let extracted;
    try {
      extracted = extractCharsetFromSite(siteDirPath, { excludeControlChars: true });
    } catch (e) {
      throw new WxBuildError(
        `options.siteDir (--site) "${options.siteDir}": failed to extract font charset: ${e && e.message ? e.message : String(e)}`,
        'WX_BUILD_INVALID_FONT_ASSET',
      );
    }
    baseCodePoints = extracted.codePoints;
    charsetSource = `site:${toPosix(path.relative(cwdAbs, siteDirPath)) || '.'}`;
  } else if (templateHtmlAsset && templateHtmlAsset.bytes) {
    const htmlText = Buffer.from(templateHtmlAsset.bytes).toString('utf8');
    baseCodePoints = normalizeCharset(htmlText, { includeAsciiPrintable: true, excludeControlChars: true });
    charsetSource = `template:${templateHtmlAsset.source}`;
  } else {
    throw new WxBuildError(
      'options.fontAssetBake: true requires options.siteDir (--site <dir>) or a template source to derive the font charset',
      'WX_BUILD_INVALID_FONT_ASSET',
    );
  }
  let codePoints = baseCodePoints.slice();
  if (options.fontAssetExtraChars !== undefined && options.fontAssetExtraChars !== null) {
    const extra = options.fontAssetExtraChars;
    const validExtra = typeof extra === 'string'
      || Array.isArray(extra)
      || (typeof extra === 'object' && typeof extra[Symbol.iterator] === 'function');
    if (!validExtra) {
      throw new WxBuildError('options.fontAssetExtraChars must be a string or an array/iterable of code points or characters', 'WX_BUILD_INVALID_FONT_ASSET');
    }
    try {
      codePoints = unionCharsets([codePoints, extra], { excludeControlChars: true }).codePoints;
    } catch (e) {
      throw new WxBuildError(`options.fontAssetExtraChars is invalid: ${e && e.message ? e.message : String(e)}`, 'WX_BUILD_INVALID_FONT_ASSET');
    }
  }
  if (codePoints.length === 0) {
    throw new WxBuildError('font charset resolved to an empty code point set', 'WX_BUILD_INVALID_FONT_ASSET');
  }
  let baked;
  try {
    baked = bakeFontAssetSync({
      fontPath: fontSource.absPath,
      codePoints,
      kernScope: options.fontAssetKernScope !== undefined ? options.fontAssetKernScope : DEFAULT_FAF1_KERN_SCOPE,
      kernTopN: options.fontAssetKernTopN !== undefined ? options.fontAssetKernTopN : DEFAULT_FAF1_KERN_TOP_N,
    });
  } catch (e) {
    throw new WxBuildError(
      `font asset bake failed for ${fontSource.kind} "${fontSource.relPath}": ${e && e.message ? e.message : String(e)}`,
      'WX_BUILD_FONT_ASSET_BAKE_FAILED',
    );
  }
  let decoded;
  try {
    decoded = decodeFontAsset(baked.bytes);
  } catch (e) {
    throw new WxBuildError(
      `font asset bake produced invalid FAF1 bytes: ${e && e.message ? e.message : String(e)}`,
      'WX_BUILD_FONT_ASSET_BAKE_FAILED',
    );
  }
  const missing = codePoints.filter((cp) => !codePointInIntervals(decoded.coverageIntervals, cp));
  if (missing.length > 0) {
    const sample = missing.slice(0, 8).map((cp) => `U+${cp.toString(16).toUpperCase()}`).join(',');
    throw new WxBuildError(
      `font ${fontSource.relPath} lacks glyph coverage for ${missing.length} requested code point(s) from ${charsetSource}: ${sample}${missing.length > 8 ? ',...' : ''} (bake failed closed; extend the font or narrow the site charset)`,
      'WX_BUILD_FONT_ASSET_MISSING_GLYPHS',
    );
  }
  const bytes = Buffer.from(baked.bytes);
  return {
    format: 'FAF1',
    formatVersion: FAF1_BAKE_VERSION,
    fileName: WX_BUILD_AIR_FONT_ASSET_PATH,
    bytes,
    sha256: sha256Hex(bytes),
    meta: baked.meta,
    fontSizePx: decoded.fontSizePx,
    unitsPerEm: decoded.unitsPerEm,
    fontHash: decoded.fontHash,
    glyphCount: decoded.glyphCount,
    kernPairCount: decoded.kernPairs.length,
    kernPoolSize: baked.meta.kernPoolSize,
    kernScope: baked.meta.kernScope,
    coverageIntervalCount: decoded.coverageIntervals.length,
    coverageProbedCount: baked.meta.coverageProbedCount,
    codePoints: codePoints.slice(),
    codePointCount: codePoints.length,
    charsetSource,
    fontSource: fontSource.relPath,
    fontSourcePath: fontSource.absPath,
    fontSourceKind: fontSource.kind,
    siteDirPath,
    source: `baked:${charsetSource}+${fontSource.kind}:${fontSource.relPath}`,
    gameIds: targetGameIds.slice(),
  };
}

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
  // 以与 tools/wx-build/air1-container.mjs openContainer 一致的布局（28B 头 + 20B 目录
  // 项）验 sections/bytes，再按冻结区段表（docs/07 §9.2，SEC_STRINGS=0x0002
  // elementStride=0）校验字符串池（池头 stringCount 与目录 elementCount
  // 一致，与 wx-entry 自带只读 AIR1 解码口径一致），并尽力触达 WXWebAssembly.instantiate
  // （仅当构建时宿主 wasm 已拷入包内对应 plan.wasmUrls；M326 只允许规范核心对
  // audit-wasm/audit_core.wasm + .wasm.br 两份；M275 起启动器探针在引擎 boot 阶段
  // 只跑一次（probe-only 构建在首个游戏分包加载成功时跑一次，WASM_PROBE_DONE
  // 守卫），绝不在每个游戏分包加载成功回调里重复实例化两份核心；M341 起探针
  // 主机只用 WXWebAssembly，不再回退 WebAssembly 全局）/
  // wx.loadFont（仅当 options.fontSource 字体已拷入包内对应 plan.fontPath，
  // R2 P2-3：无字体资产时只打 skipped 行，绝不凭空路径触发模拟器 ENOENT
  // error 行）/2D canvas 能力，各打一行结构化日志。探针纯同步、零依赖、绝不抛错中断
  // 启动器（能力缺失/读取失败都只记日志），且只用 ES5 语法以兼容模拟器
  // 编译（仓库文件零 node: 导入、零 eval/Function，check-wx-sources 门）。
  // 零/单文件 vm 沙箱（console/module/exports/wx/WXWebAssembly/GameGlobal）可直接执行本脚本；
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
  // existing M288/M425/M437/M478 probe launcher output is unchanged.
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
  // M437/M341：带引擎 bundle 时主包 launcher 先 require 共享引擎并完成 boot 预热，
  // 成功后才触发 loadSubpackage；--probe-only 显式证据/测试构建（无引擎 bundle）
  // 使用纯探针启动器（不含引擎 boot 接线）。真实 wx 宿主 game.js 是 CommonJS（require 可用），
  // boot/require/export 失败一律 fail-closed；仅在无 require 的非 CommonJS 宿主
  // （M425 launcher vm 沙箱形态）退化为旧探针路径并只记 skipped 行，绝不输出 ok。
  const hasEngineBundle = Boolean(plan && plan.engineBundle);
  const engineDest = plan && plan.engineBundle && typeof plan.engineBundle.dest === 'string'
    ? plan.engineBundle.dest
    : WX_BUILD_ENGINE_BUNDLE_PATH;
  const engineSubpackageName = plan && plan.engineBundle && plan.engineBundle.subpackage
    ? plan.engineBundle.subpackage.name
    : WX_BUILD_ENGINE_SUBPACKAGE.name;
  let wasmSubpackageName = null;
  if (plan && Array.isArray(plan.subpackages)) {
    wasmSubpackageName = plan.subpackages.some((s) => s.name === WX_BUILD_WASM_SUBPACKAGE.name)
      ? WX_BUILD_WASM_SUBPACKAGE.name
      : null;
  } else if (plan && Array.isArray(plan.wasmUrls)) {
    const hasAuditWasm = plan.wasmUrls.some((u) => u === WX_ENTRY_AUDIT_CORE_WASM_PATHS.core
      || u === WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr);
    wasmSubpackageName = hasAuditWasm ? WX_BUILD_WASM_SUBPACKAGE.name : null;
  } else if (hasEngineBundle) {
    wasmSubpackageName = WX_BUILD_WASM_SUBPACKAGE.name;
  }
  const templatePaths = {};
  const rulesPaths = {};
  const keyframesPaths = {};
  const fontAssetPaths = {};
  for (const t of (plan && plan.templates ? plan.templates : [])) {
    // bootGame templatePath is relative to the subpackage root (games/<id>/).
    if (plan && plan.templateHtmlAsset) templatePaths[t.gameId] = WX_BUILD_AIR_TEMPLATE_PATH;
    if (plan && plan.prebakedRules) {
      rulesPaths[t.gameId] = WX_BUILD_AIR_RULES_PATH;
      keyframesPaths[t.gameId] = WX_BUILD_AIR_KEYFRAMES_PATH;
    }
    if (plan && Array.isArray(plan.fontAssets)
      && plan.fontAssets.some((asset) => asset.dest === `games/${t.gameId}/${WX_BUILD_AIR_FONT_ASSET_PATH}`)) {
      fontAssetPaths[t.gameId] = WX_BUILD_AIR_FONT_ASSET_PATH;
    }
  }
  const subpackageLoadLines = (pad, withAirBoot, withSubpackageFontProbe) => [
    `${pad}if (wxApi && typeof wxApi.loadSubpackage === 'function') {`,
    `${pad}  SUBPACKAGES.forEach(function (name) {`,
    `${pad}    wxApi.loadSubpackage({`,
    `${pad}      name: name,`,
    `${pad}      success: function () {`,
    `${pad}        console.log('[audit-wx-build] subpackage loaded: ' + name);`,
    ...(withAirBoot ? [`${pad}        runAirBoot(name);`] : []),
    `${pad}        probeWasm();`,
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
  // Phase E engine-bundle launcher (AIR1 single-track, no legacy mountir):
  // The main package ships only this tiny launcher. It loads the
  // `audit-engine` subpackage first (WeChat auto-executes its root game.js,
  // which attaches the engine export namespace onto ENGINE_GLOBAL_KEY), then
  // the `audit-wasm` subpackage (canonical staged wasm paths), then runs the
  // AIR1 engine-level zero-template boot prewarm, then triggers each game
  // subpackage; on game subpackage load success it boots the shared AIR1 stack
  // via engine.createWxEntry(...).bootGame(name, ...) (reads baked
  // games/<id>/template.html, rules.apr1, keyframes.json and font.faf1
  // fail-closed in wx-entry) and renders one frame.
  // Fail-closed: every failure logs one structured `[audit-wx-engine] ...`
  // error line and never forges an ok line or loads game subpackages early.
  const engineRuntimeLines = hasEngineBundle ? [
    '  function engineNow() {',
    "    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') {",
    '      return performance.now();',
    '    }',
    '    return Date.now();',
    '  }',
    '  function engineErrorMessage(err) {',
    "    if (err && typeof err === 'object') {",
    "      if (typeof err.message === 'string' && err.message.length > 0) return err.message;",
    "      if (typeof err.errMsg === 'string' && err.errMsg.length > 0) return err.errMsg;",
    '    }',
    '    return String(err);',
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
    '  function airFailLog(name, code, message) {',
    "    var text = String(message === undefined || message === null ? 'unknown error' : message).replace(/\\s+/g, ' ');",
    "    var line = ENGINE_LOG_PREFIX + ' air boot failed game=' + String(name) + ' code=' + String(code || 'WX_ENGINE_AIR_BOOT_FAILED') + ' message=' + JSON.stringify(text);",
    "    if (typeof console !== 'undefined' && console && typeof console.error === 'function') {",
    '      console.error(line);',
    '    } else {',
    '      console.log(line);',
    '    }',
    '  }',
    '  function readEngineGlobal() {',
    '    try {',
    '      if (typeof GameGlobal !== \'undefined\' && GameGlobal && GameGlobal[ENGINE_GLOBAL_KEY]) return GameGlobal[ENGINE_GLOBAL_KEY];',
    '    } catch (e) {}',
    '    return null;',
    '  }',
    '  function loadGameSubpackage(name, onLoaded, onFailed) {',
    '    var entry = null;',
    '    try { entry = resolveAirEntry(); } catch (entryErr) { entry = null; }',
    "    if (entry && typeof entry.loadSubpackage === 'function') {",
    '      var pending = null;',
    '      try {',
    '        pending = entry.loadSubpackage(name);',
    '      } catch (loadError) {',
    '        onFailed(loadError);',
    '        return;',
    '      }',
    '      if (pending && typeof pending.then === \'function\') {',
    '        pending.then(function () { onLoaded(); }, onFailed);',
    '      } else {',
    '        onLoaded();',
    '      }',
    '      return;',
    '    }',
    "    if (wxApi && typeof wxApi.loadSubpackage === 'function') {",
    '      wxApi.loadSubpackage({',
    '        name: name,',
    '        success: function () { onLoaded(); },',
    '        fail: function (error) { onFailed(error); }',
    '      });',
    '      return;',
    '    }',
    '    onFailed({ errMsg: \'wx.loadSubpackage unavailable in this host\' });',
    '  }',
    '  function loadSubpackageByName(name, onLoaded, onFailed) {',
    "    if (!wxApi || typeof wxApi.loadSubpackage !== 'function') {",
    '      onFailed({ errMsg: \'wx.loadSubpackage unavailable in this host\' });',
    '      return;',
    '    }',
    '    wxApi.loadSubpackage({',
    '      name: name,',
    '      success: function () { onLoaded(); },',
    '      fail: function (error) { onFailed(error); }',
    '    });',
    '  }',
    '  function onGameSubpackageLoaded(name) {',
    "    console.log('[audit-wx-build] subpackage loaded: ' + name);",
    '    runAirBoot(name);',
    '    runProbe(name);',
    ...(hasSubpackageFonts ? ['    probeSubpackageFont(name);'] : []),
    '  }',
    '  function loadGameSubpackages() {',
    '    for (var i = 0; i < SUBPACKAGES.length; i += 1) {',
    '      var name = SUBPACKAGES[i];',
    '      loadGameSubpackage(name, (function (gameName) {',
    '        return function () { onGameSubpackageLoaded(gameName); };',
    '      })(name), (function (gameName) {',
    '        return function (error) {',
    "          console.error('[audit-wx-build] subpackage load failed: ' + gameName, error);",
    '        };',
    '      })(name));',
    '    }',
    '  }',
    '  function resolveAirEntry() {',
    '    if (AIR_ENTRY) return AIR_ENTRY;',
    "    if (!ENGINE_MODULE || typeof ENGINE_MODULE.createWxEntry !== 'function') return null;",
    '    var subpackages = [];',
    '    for (var i = 0; i < SUBPACKAGES.length; i += 1) {',
    '      subpackages.push({ name: SUBPACKAGES[i], root: ROOTS[SUBPACKAGES[i]] });',
    '    }',
    '    AIR_ENTRY = ENGINE_MODULE.createWxEntry({ wx: wxApi, subpackages: subpackages });',
    "    if (AIR_ENTRY && typeof AIR_ENTRY.start === 'function') AIR_TOKEN = AIR_ENTRY.start();",
    '    return AIR_ENTRY;',
    '  }',
    '  function getScreenCanvasOnce() {',
    '    if (SCREEN_CANVAS) return SCREEN_CANVAS;',
    "    if (!wxApi || typeof wxApi.createCanvas !== 'function') return null;",
    '    try {',
    '      SCREEN_CANVAS = wxApi.createCanvas();',
    '    } catch (canvasError) {',
    '      SCREEN_CANVAS = null;',
    '    }',
    '    return SCREEN_CANVAS;',
    '  }',
    '  function runAirBoot(name) {',
    '    try {',
    '      if (!ENGINE_MODULE) return;',
    '      var entry = resolveAirEntry();',
    "      if (!entry || typeof entry.bootGame !== 'function') {",
    "        airFailLog(name, 'WX_ENGINE_AIR_ENTRY_MISSING', 'audit-engine subpackage does not expose createWxEntry (AIR1 entry)');",
    '        return;',
    '      }',
    '      var bootOptions = {',
    '        templatePath: TEMPLATE_PATHS[name] || null,',
    '        precompiledRulesPath: RULES_PATHS[name] || null,',
    '        keyframesPath: KEYFRAMES_PATHS[name] || null,',
    '        fontAssetPath: FONT_ASSET_PATHS[name] || null,',
    '        fontFamily: AIR_FONT_FAMILY,',
    '        coreWasmPackagePath: AIR_CORE_WASM_PATH',
    '      };',
    '      var screenCanvas = getScreenCanvasOnce();',
    '      if (screenCanvas) bootOptions.screenCanvas = screenCanvas;',
    '      if (AIR_TOKEN) bootOptions.token = AIR_TOKEN;',
    '      if (ENGINE_BOOT_RESULT && ENGINE_BOOT_RESULT.coreWasmModule) bootOptions.coreWasmModule = ENGINE_BOOT_RESULT.coreWasmModule;',
    '      var pending = null;',
    '      try {',
    '        pending = entry.bootGame(name, bootOptions);',
    '      } catch (bootError) {',
    "        airFailLog(name, bootError && bootError.code ? bootError.code : 'WX_ENGINE_AIR_BOOT_FAILED', engineErrorMessage(bootError));",
    '        return;',
    '      }',
    "      if (!pending || typeof pending.then !== 'function') {",
    "        airFailLog(name, 'WX_ENGINE_AIR_BOOT_INVALID_RESULT', 'bootGame did not return a promise');",
    '        return;',
    '      }',
    '      pending.then(function (controller) {',
    '        AIR_BOOT_CONTROLLER = controller;',
    '        var frame = null;',
    '        try {',
    "          frame = controller && typeof controller.renderFrame === 'function' ? controller.renderFrame(0) : null;",
    '        } catch (frameError) {',
    "          airFailLog(name, 'WX_ENGINE_AIR_FIRST_FRAME_FAILED', engineErrorMessage(frameError));",
    '          return;',
    '        }',
    '        if (!frame || frame.rendered !== true) {',
    "          airFailLog(name, 'WX_ENGINE_AIR_FIRST_FRAME_FAILED', 'AIR1 first frame did not render (' + engineErrorMessage(frame && frame.reason ? frame.reason : 'unknown') + ')');",
    '          return;',
    '        }',
    "        var drawCalls = typeof frame.drawCalls === 'number' && isFinite(frame.drawCalls) ? frame.drawCalls : 0;",
    "        var instances = typeof frame.instanceCount === 'number' && isFinite(frame.instanceCount) ? frame.instanceCount : 0;",
    "        var glyphs = typeof frame.drawnGlyphs === 'number' && isFinite(frame.drawnGlyphs) ? frame.drawnGlyphs : 0;",
    '        var disposed = false;',
    '        try {',
    "          if (controller && typeof controller.dispose === 'function') {",
    '            var disposeResult = controller.dispose();',
    '            disposed = !!(disposeResult && disposeResult.disposed);',
    '          }',
    '        } catch (disposeError) { disposed = false; }',
    '        AIR_BOOT_CONTROLLER = null;',
    "        console.log(ENGINE_LOG_PREFIX + ' air boot ok game=' + name + ' drawCalls=' + drawCalls + ' instanceCount=' + instances + ' drawnGlyphs=' + glyphs + ' disposed=' + (disposed ? 'true' : 'false') + ' stack=air1');",
    '      }, function (bootError) {',
    "        airFailLog(name, bootError && (bootError.code || bootError.errCode) ? (bootError.code || bootError.errCode) : 'WX_ENGINE_AIR_BOOT_FAILED', engineErrorMessage(bootError));",
    '      });',
    '    } catch (probeError) {',
    "      airFailLog(name, 'WX_ENGINE_AIR_BOOT_PROBE_FAILED', engineErrorMessage(probeError));",
    '    }',
    '  }',
    '  function runEnginePrewarm(moduleLoadStartMs) {',
    '    var engine = readEngineGlobal();',
    "    if (!engine || (typeof engine !== 'object' && typeof engine !== 'function')) {",
    "      engineFailLog('WX_ENGINE_BUNDLE_INVALID', 'audit-engine subpackage did not attach the engine namespace at ' + ENGINE_GLOBAL_KEY);",
    '      return;',
    '    }',
    "    var bootFn = typeof engine.bootWxAuditEngine === 'function' ? engine.bootWxAuditEngine : null;",
    '    if (!bootFn) {',
    "      engineFailLog('WX_ENGINE_BOOT_EXPORT_MISSING', 'audit-engine subpackage does not export bootWxAuditEngine');",
    '      return;',
    '    }',
    '    ENGINE_MODULE = engine;',
    '    var onBootOk = function (result) {',
    '      if (result && result.ok === true) {',
    '        ENGINE_BOOT_RESULT = result;',
    '        probeWasm();',
    '        loadGameSubpackages();',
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
    '  function startEngineBoot() {',
    '    var moduleLoadStartMs = engineNow();',
    "    if (!wxApi || typeof wxApi.loadSubpackage !== 'function') {",
    "      console.log(ENGINE_LOG_PREFIX + ' boot prewarm skipped: wx.loadSubpackage unavailable in this host');",
    '      return;',
    '    }',
    '    loadSubpackageByName(ENGINE_SUBPACKAGE, function () {',
    "      console.log('[audit-wx-build] subpackage loaded: ' + ENGINE_SUBPACKAGE);",
    '      if (!WASM_SUBPACKAGE) {',
    '        runEnginePrewarm(moduleLoadStartMs);',
    '        return;',
    '      }',
    '      loadSubpackageByName(WASM_SUBPACKAGE, function () {',
    "        console.log('[audit-wx-build] subpackage loaded: ' + WASM_SUBPACKAGE);",
    '        runEnginePrewarm(moduleLoadStartMs);',
    '      }, function (error) {',
    "        engineFailLog('WX_ENGINE_WASM_SUBPACKAGE_LOAD_FAILED', engineErrorMessage(error));",
    '      });',
    '    }, function (error) {',
    "      engineFailLog('WX_ENGINE_SUBPACKAGE_LOAD_FAILED', engineErrorMessage(error));",
    '    });',
    '  }',
    '  startEngineBoot();',
  ] : [];

  // Subpackage font probe: emitted only when a subpackage font asset is
  // configured; it reads SUBPACKAGE_FONTS[name] and is invoked at the end of
  // the matching loadSubpackage success callback (never on fail, never before
  // the subpackage loaded). Log lines use the distinct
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
      '  // M1491 Phase E: engine bundle lives in the `audit-engine` subpackage (auto-',
      '  // executed on wx.loadSubpackage, exports attached at ENGINE_GLOBAL_KEY) and',
      '  // audit wasm lives in the `audit-wasm` subpackage; the launcher only loads',
      '  // subpackages, runs the AIR1 zero-template boot prewarm, then boots each',
      '  // game subpackage through engine.createWxEntry(...).bootGame(...).',
    ] : []),
    `  var SUBPACKAGES = ${JSON.stringify(names)};`,
    `  var ROOTS = ${JSON.stringify(roots)};`,
    `  var WASM_URLS = ${JSON.stringify(wasmUrls)};`,
    '  var WASM_PROBE_DONE = false;',
    `  var FONT_PATH = ${JSON.stringify(fontPath)};`,
    ...(hasSubpackageFonts ? [`  var SUBPACKAGE_FONTS = ${JSON.stringify(subpackageFonts)};`] : []),
    ...(hasEngineBundle ? [
      `  var ENGINE_SUBPACKAGE = ${JSON.stringify(engineSubpackageName)};`,
      `  var WASM_SUBPACKAGE = ${JSON.stringify(wasmSubpackageName)};`,
      `  var ENGINE_DEST = ${JSON.stringify(engineDest)};`,
      `  var ENGINE_GLOBAL_KEY = ${JSON.stringify(WX_BUILD_ENGINE_GLOBAL_KEY)};`,
      "  var ENGINE_LOG_PREFIX = '[audit-wx-engine]';",
      '  var ENGINE_FAILURE_LOGGED = false;',
      '  var ENGINE_MODULE = null;',
      '  var ENGINE_BOOT_RESULT = null;',
      '  var AIR_ENTRY = null;',
      '  var AIR_TOKEN = null;',
      '  var AIR_BOOT_CONTROLLER = null;',
      '  var SCREEN_CANVAS = null;',
      `  var TEMPLATE_PATHS = ${JSON.stringify(templatePaths)};`,
      `  var RULES_PATHS = ${JSON.stringify(rulesPaths)};`,
      `  var KEYFRAMES_PATHS = ${JSON.stringify(keyframesPaths)};`,
      `  var FONT_ASSET_PATHS = ${JSON.stringify(fontAssetPaths)};`,
      `  var AIR_FONT_FAMILY = ${JSON.stringify(WX_BUILD_AIR_FONT_FAMILY)};`,
      `  var AIR_CORE_WASM_PATH = ${JSON.stringify(WX_BUILD_AIR_CORE_WASM_PATH)};`,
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
    '      var host = (typeof WXWebAssembly !== \'undefined\' && WXWebAssembly) ? WXWebAssembly : null;',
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
    '    if (WASM_PROBE_DONE) return;',
    '    WASM_PROBE_DONE = true;',
    '    try {',
    '      var host = (typeof WXWebAssembly !== \'undefined\' && WXWebAssembly) ? WXWebAssembly : null;',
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
    '    probeLoadFont();',
    '    probeCanvas2d();',
    '  }',
    ...engineRuntimeLines,
    ...(hasEngineBundle ? [] : subpackageLoadLines('  ', false, hasSubpackageFonts)),
    '})();',
    '',
  ].join('\n');
}

// Phase E（M1491）子包 game.js 工厂：真实构建（引擎 bundle）输出 AIR1 薄工厂：
// 顶层零 require、零 canvas/GL/rAF/全局访问，工厂调用时从全局槽
// __AUDIT_WX_AIR_ENGINE__（GameGlobal[GLOBAL_KEY] 或注入的 options.engine）惰性
// 解析共享引擎，经 engine.createWxEntry(...) 暴露 loadSubpackage / boot /
// createGame（三者 merge factory/game/call 选项并经 bootGame(gameId, options)
// 启动单一 VirtualDocument 上的 AIR1 运行时）；M326 P2-1：factory-only 键（engine）
// 在 createEntry/bootWithLayers 前剥离，绝不混入 bootGame 选项（wx-entry bootGame
// 严格白名单会以 WX_ENTRY_INVALID_OPTIONS 拒绝未知键）；其余选项原样透传，仍由
// bootGame 的严格白名单 fail-closed 校验。仅显式 probeOnly 证据/测试构建输出
// 无引擎的 M288 桩工厂（不再有任何生产默认路径）。
// 旧 mount/mountEntries/计时/渲染器门面已按蓝图 §6.5 删除，不做双轨保留。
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
  return `${[...header, `// Phase E (M1491) AIR1 subpackage entry: the shared AIR1 engine lives in the
// 'audit-engine' subpackage (auto-executed on wx.loadSubpackage; its namespace
// is attached at the documented global slot ${WX_BUILD_ENGINE_GLOBAL_KEY}).
// This thin factory never requires across subpackages and never touches wx/GL
// at module top level: factory invocation / boot() resolves the engine lazily
// and boots the shared AIR1 single-document stack through
// engine.createWxEntry(...).bootGame(gameId, options) reading the baked
// games/<id>/template.html + optional packaged font bytes.
module.exports = function startAuditWxSubpackage(factoryOptions) {
  var GAME_ID = ${JSON.stringify(gameId)};
  var GAME_ROOT = 'games/' + GAME_ID;
  var ENGINE_GLOBAL_KEY = ${JSON.stringify(WX_BUILD_ENGINE_GLOBAL_KEY)};
  function isPlainOptions(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
  function errorMessage(error) {
    if (error && typeof error === 'object') {
      if (typeof error.message === 'string' && error.message.length > 0) return error.message;
      if (typeof error.errMsg === 'string' && error.errMsg.length > 0) return error.errMsg;
    }
    return String(error);
  }
  function makeError(code, message) {
    var err = new Error(message);
    err.code = code;
    return err;
  }
  function readEngineGlobal() {
    try {
      if (typeof GameGlobal !== 'undefined' && GameGlobal && GameGlobal[ENGINE_GLOBAL_KEY]) return GameGlobal[ENGINE_GLOBAL_KEY];
    } catch (e) {}
    return null;
  }
  function readWxHost(source) {
    if (isPlainOptions(source) && source.wx && typeof source.wx === 'object') return source.wx;
    if (typeof wx !== 'undefined' && wx) return wx;
    return null;
  }
  var baseOptions = isPlainOptions(factoryOptions) ? factoryOptions : {};
  // Factory-only keys consumed by this wrapper must never leak into
  // entry options or bootGame options (wx-entry bootGame validates a strict
  // allowlist and rejects unknown keys). All other keys pass through and are
  // validated fail-closed by bootGame.
  var FACTORY_ONLY_OPTION_KEYS = { engine: true };
  function stripFactoryOnlyOptions(source) {
    var out = {};
    var keys = Object.keys(source);
    for (var i = 0; i < keys.length; i += 1) {
      if (!FACTORY_ONLY_OPTION_KEYS[keys[i]]) out[keys[i]] = source[keys[i]];
    }
    return out;
  }
  function resolveEngine() {
    if (baseOptions.engine) return baseOptions.engine;
    return readEngineGlobal();
  }
  function createEntry(entryOptions) {
    var engine = resolveEngine();
    if (!engine || typeof engine.createWxEntry !== 'function') {
      throw makeError('WX_WX_SUBPACKAGE_AIR_ENGINE_UNAVAILABLE', 'audit-engine subpackage is not loaded (global ' + ENGINE_GLOBAL_KEY + ' / createWxEntry unavailable)');
    }
    var opts = isPlainOptions(entryOptions) ? entryOptions : {};
    var wxHost = readWxHost(opts) || readWxHost(baseOptions);
    var entryOpts = { wx: wxHost, subpackages: [{ name: GAME_ID, root: GAME_ROOT }] };
    var forwardedOpts = stripFactoryOnlyOptions(opts);
    var keys = Object.keys(forwardedOpts);
    for (var i = 0; i < keys.length; i += 1) {
      if (keys[i] !== 'wx') entryOpts[keys[i]] = forwardedOpts[keys[i]];
    }
    return { engine: engine, entry: engine.createWxEntry(entryOpts) };
  }
  function mergeBootOptions(layers) {
    var merged = {};
    var sources = layers || [];
    for (var i = 0; i < sources.length; i += 1) {
      var source = sources[i];
      if (source === undefined || source === null) continue;
      if (!isPlainOptions(source)) {
        return { error: makeError('WX_WX_SUBPACKAGE_BOOT_INVALID_OPTIONS', 'wx subpackage boot options must be a plain object') };
      }
      var keys = Object.keys(source);
      for (var k = 0; k < keys.length; k += 1) merged[keys[k]] = source[keys[k]];
    }
    return { options: merged };
  }
  function bootWithLayers(layers) {
    var mergedResult = mergeBootOptions(layers);
    if (mergedResult.error) return Promise.reject(mergedResult.error);
    var merged = mergedResult.options;
    var wxHost = readWxHost(merged);
    if (!wxHost) {
      return Promise.reject(makeError('WX_WX_SUBPACKAGE_WX_UNAVAILABLE', 'wx host object is required to boot subpackage ' + GAME_ID));
    }
    var resolved;
    try {
      resolved = createEntry({ wx: wxHost });
    } catch (createError) {
      return Promise.reject(createError);
    }
    var entry = resolved.entry;
    var bootOptions = stripFactoryOnlyOptions(merged);
    bootOptions.wx = wxHost;
    return entry.loadSubpackage(GAME_ID).then(function () {
      return entry.bootGame(GAME_ID, bootOptions);
    });
  }
  return {
    gameId: GAME_ID,
    root: GAME_ROOT,
    engine: resolveEngine(),
    createEntry: createEntry,
    loadSubpackage: function (overrides) {
      var resolved;
      try {
        resolved = createEntry(isPlainOptions(overrides) ? overrides : {});
      } catch (createError) {
        return Promise.reject(createError);
      }
      return resolved.entry.loadSubpackage(GAME_ID);
    },
    boot: function (bootOptions) {
      return bootWithLayers([baseOptions, bootOptions]);
    },
    createGame: function (gameOptions) {
      return {
        gameId: GAME_ID,
        root: GAME_ROOT,
        engine: resolveEngine(),
        createEntry: function (entryOptions) {
          var merged = mergeBootOptions([baseOptions, gameOptions, entryOptions]);
          if (merged.error) throw merged.error;
          return createEntry(merged.options);
        },
        boot: function (bootOptions) {
          return bootWithLayers([baseOptions, gameOptions, bootOptions]);
        }
      };
    }
  };
};
`].join('\n')}\n`;
}
const AUDIT_ROOT_ABS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_ENGINE_ENTRY_ABS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'engine-entry.mjs');

// M326 strict canonical wasm staging allowlist + M341 array-only options. The
// only wasm assets build-wx stages are the canonical unified core pair at
// audit-wasm/audit_core.wasm[.br], sourced from crates/audit-core/dist or
// an explicit core override (auditWasmOverrides {core, coreBr} /
// coreWasmPath / coreBrWasmPath). The legacy single-value M288 compat aliases
// (`wasmSource` / `wasmUrl`) are retired: only the `wasmSources` / `wasmUrls`
// arrays remain. Any other wasm option key, source, destination or wasmUrl is
// rejected fail-closed.
const WX_BUILD_WASM_OPTION_KEYS = Object.freeze([
  'wasmSources',
  'wasmUrls',
  'stageAuditWasm',
  'auditWasmOverrides',
  'coreWasmPath',
  'coreBrWasmPath',
  'auditWasmMinBytes',
]);

function assertAllowedWasmOptions(options) {
  for (const key of Object.keys(options || {})) {
    if (/wasm/i.test(key) && !WX_BUILD_WASM_OPTION_KEYS.includes(key)) {
      throw new WxBuildError(
        `options.${key} is not a supported wasm option; the canonical staging allowlist accepts only ${WX_BUILD_WASM_OPTION_KEYS.join(', ')} (wasm assets are the canonical core pair ${CANONICAL_AUDIT_WASM_PATHS_LOWER.join(', ')})`,
        'WX_BUILD_INVALID_AUDIT_WASM',
      );
    }
  }
}

function assertAuditWasmOverrideKeys(options) {
  const overrides = options.auditWasmOverrides;
  if (overrides === undefined || overrides === null) return;
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new WxBuildError('options.auditWasmOverrides must be an object { core?, coreBr? }', 'WX_BUILD_INVALID_AUDIT_WASM');
  }
  for (const key of Object.keys(overrides)) {
    if (key !== 'core' && key !== 'coreBr') {
      throw new WxBuildError(
        `options.auditWasmOverrides.${key} is not allowed: the canonical audit core override allowlist accepts only { core?, coreBr? }`,
        'WX_BUILD_INVALID_AUDIT_WASM',
      );
    }
    const value = overrides[key];
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
      throw new WxBuildError(`options.auditWasmOverrides.${key} must be a non-empty host path`, 'WX_BUILD_INVALID_AUDIT_WASM');
    }
  }
}

function hasEngineBundleIntent(options) {
  return (options.engineEntry !== undefined && options.engineEntry !== null)
    || (options.engineBundle !== undefined && options.engineBundle !== null && options.engineBundle !== false);
}

// M341 build modes (probe-only retired as production default):
//   'engine-bundle' – the ONLY real build (default when no mode flag is given):
//                     engine bundle (default entry tools/wx-build/engine-entry.mjs
//                     unless engineEntry/engineBundle overrides) + canonical
//                     unified core pair staged from crates/audit-core/dist.
//   'probe-only'    – explicit evidence/test flag options.probeOnly / --probe-only:
//                     no engine bundle, stub subpackage factory, probe-only
//                     launcher, wasm-free unless the canonical core is explicitly
//                     requested. Kept behind the explicit flag only.
function resolveBuildMode(options = {}) {
  const probeOnly = options.probeOnly;
  if (probeOnly !== undefined && probeOnly !== null && typeof probeOnly !== 'boolean') {
    throw new WxBuildError(
      `options.probeOnly must be a boolean (true = explicit evidence/test probe-only build), got ${JSON.stringify(probeOnly)}`,
      'WX_BUILD_INVALID_BUILD_MODE',
    );
  }
  const wantsProbeOnly = probeOnly === true;
  if (wantsProbeOnly && hasEngineBundleIntent(options)) {
    throw new WxBuildError(
      'options.probeOnly (--probe-only) evidence/test builds cannot be combined with engine bundle options (engineBundle/engineEntry); pick exactly one build mode',
      'WX_BUILD_INVALID_BUILD_MODE',
    );
  }
  if (!wantsProbeOnly && options.engineBundle === false) {
    throw new WxBuildError(
      'options.engineBundle:false no longer selects a probe-only build: engine-bundle + canonical core is the default (and only real) build and probe-only evidence/test builds require explicit options.probeOnly:true (--probe-only)',
      'WX_BUILD_INVALID_BUILD_MODE',
    );
  }
  return wantsProbeOnly ? 'probe-only' : 'engine-bundle';
}

function hasCoreAuditWasmOverride(options) {
  if (options.auditWasmOverrides && typeof options.auditWasmOverrides === 'object' && !Array.isArray(options.auditWasmOverrides)) {
    if (options.auditWasmOverrides.core !== undefined || options.auditWasmOverrides.coreBr !== undefined) return true;
  }
  return (options.coreWasmPath !== undefined && options.coreWasmPath !== null)
    || (options.coreBrWasmPath !== undefined && options.coreBrWasmPath !== null);
}

function normalizeWasmSourceList(options) {
  if (options.wasmSources === undefined || options.wasmSources === null) return [];
  if (!Array.isArray(options.wasmSources)) {
    throw new WxBuildError('options.wasmSources must be an array of canonical audit core host paths (the single-value wasmSource alias is retired)', 'WX_BUILD_INVALID_WASM_URL');
  }
  return options.wasmSources.slice();
}

function normalizeWasmDestList(options) {
  if (options.wasmUrls === undefined || options.wasmUrls === null) return [];
  if (!Array.isArray(options.wasmUrls)) {
    throw new WxBuildError('options.wasmUrls must be an array of canonical audit wasm package paths (the single-value wasmUrl alias is retired)', 'WX_BUILD_INVALID_WASM_URL');
  }
  return options.wasmUrls.slice();
}

function canonicalAuditWasmSourceFor(src) {
  const basename = path.posix.basename(String(src).replace(/\\/g, '/'));
  return CANONICAL_AUDIT_WASM_SOURCE_MAP.get(basename) || null;
}

function assertCanonicalAuditWasmSource(src, label = 'options.wasmSources (--wasm)') {
  const canonical = canonicalAuditWasmSourceFor(src);
  if (!canonical) {
    throw new WxBuildError(
      `${label} "${String(src)}" is not allowed: the canonical staging allowlist accepts only the unified core artifacts ${[...CANONICAL_AUDIT_WASM_SOURCE_MAP.keys()].join(', ')} (staged at ${CANONICAL_AUDIT_WASM_PATHS_LOWER.join(', ')})`,
      'WX_BUILD_INVALID_WASM_URL',
    );
  }
  return canonical;
}

function validateWasmStagingInputs(options) {
  assertAllowedWasmOptions(options);
  assertAuditWasmOverrideKeys(options);
  const rawSources = normalizeWasmSourceList(options);
  const rawDests = normalizeWasmDestList(options);
  for (const src of rawSources) {
    if (typeof src !== 'string' || !src.trim()) {
      throw new WxBuildError('each --wasm source must be a non-empty host path', 'WX_BUILD_INVALID_WASM_URL');
    }
  }
  for (const dest of rawDests) {
    if (typeof dest !== 'string' || !dest.trim()) {
      throw new WxBuildError('each --wasm-out destination must be a non-empty package path', 'WX_BUILD_INVALID_WASM_URL');
    }
    validateWasmUrl(dest);
  }
  if (rawSources.length > 0 && rawDests.length > 0 && rawDests.length !== rawSources.length) {
    throw new WxBuildError(
      `--wasm-out/--wasm count mismatch (${rawDests.length} destination(s) for ${rawSources.length} source(s)); pair --wasm-out positionally with --wasm`,
      'WX_BUILD_INVALID_WASM_URL',
    );
  }
  for (const src of rawSources) assertCanonicalAuditWasmSource(src);
  if (rawSources.length === 0 && rawDests.length > 0) {
    throw new WxBuildError(
      'declared-only wasm staging is not allowed: wasm assets must be sourced from crates/audit-core/dist or an explicit core override (options.auditWasmOverrides.core/coreBr, coreWasmPath/coreBrWasmPath)',
      'WX_BUILD_INVALID_WASM_URL',
    );
  }
  return { rawSources, rawDests };
}

function validateStageAuditWasmOption(options) {
  const value = options.stageAuditWasm;
  if (value === undefined || value === null) return null;
  if (value === true || value === 'core') return 'core';
  if (value === false || value === 'never') return 'none';
  throw new WxBuildError(
    `options.stageAuditWasm must be true, false, 'core' or 'never' (got ${JSON.stringify(value)}): the canonical unified core pair ${CANONICAL_AUDIT_WASM_PATHS_LOWER.join(', ')} is the only audit wasm build-wx stages`,
    'WX_BUILD_INVALID_AUDIT_WASM',
  );
}

// M341 staging policy (canonical core pair is the only wasm):
//   engine-bundle (default real build) – ALWAYS 'core'; stageAuditWasm:false/'never'
//     is rejected because the real build is engine bundle + canonical core.
//   probe-only (explicit options.probeOnly / --probe-only evidence/test build) –
//     'core' only when explicitly requested (stageAuditWasm:true/'core', canonical
//     core override, canonical --wasm sources); 'none' otherwise.
function computeAuditWasmStagingMode(options) {
  const { rawSources } = validateWasmStagingInputs(options);
  const stage = validateStageAuditWasmOption(options);
  const mode = resolveBuildMode(options);
  if (mode === 'engine-bundle') {
    if (stage === 'none') {
      throw new WxBuildError(
        "options.stageAuditWasm:false/'never' is not available in the engine-bundle build: the canonical unified core pair is always staged; use options.probeOnly:true (--probe-only) for a wasm-free evidence/test probe build",
        'WX_BUILD_INVALID_AUDIT_WASM',
      );
    }
    return 'core';
  }
  if (stage === 'none') return 'none';
  if (stage === 'core') return 'core';
  if (hasCoreAuditWasmOverride(options)) return 'core';
  if (rawSources.some((src) => canonicalAuditWasmSourceFor(src) !== null)) return 'core';
  return 'none';
}

export function auditWasmStagingMode(options = {}) {
  return computeAuditWasmStagingMode(options);
}

export function auditWasmStagingForBuild(options = {}) {
  return auditWasmStagingMode(options) !== 'none';
}

function readHostAssetFile(hostPath, label) {
  let bytes;
  try {
    const stat = fs.statSync(hostPath);
    if (!stat.isFile()) throw new WxBuildError(`${label}: source is not a file: ${hostPath}`, 'WX_BUILD_ASSET_NOT_FOUND');
    bytes = fs.readFileSync(hostPath);
  } catch (e) {
    if (e instanceof WxBuildError) throw e;
    throw new WxBuildError(`${label}: source not found: ${hostPath} (${e && e.message ? e.message : String(e)})`, 'WX_BUILD_ASSET_NOT_FOUND');
  }
  return bytes;
}

function resolveCoreWasmOverride(options, key) {
  assertAuditWasmOverrideKeys(options);
  const overrides = options.auditWasmOverrides;
  if (overrides && typeof overrides === 'object' && overrides[key] !== undefined) {
    if (typeof overrides[key] !== 'string' || !overrides[key].trim()) {
      throw new WxBuildError(`options.auditWasmOverrides.${key} must be a non-empty host path`, 'WX_BUILD_INVALID_AUDIT_WASM');
    }
    return overrides[key];
  }
  const optKey = key === 'core' ? 'coreWasmPath' : 'coreBrWasmPath';
  if (Object.prototype.hasOwnProperty.call(options, optKey)
    && options[optKey] !== undefined && options[optKey] !== null) {
    if (typeof options[optKey] !== 'string' || !options[optKey].trim()) {
      throw new WxBuildError(`options.${optKey} must be a non-empty host path`, 'WX_BUILD_INVALID_AUDIT_WASM');
    }
    return options[optKey];
  }
  return null;
}

// M186/M232/M256/M386/M418/M485 fail-closed build-time validation of the
// unified core pair (ABI 5 only, the default staged artifact is dist):
//   - plain wasm compiles, 0 imports, audit-core ABI 5 profile surface:
//     325 required / 325 allowed (322 namespace exports incl. the 131 additive
//     v5 slice exports + 2 core ABI + memory, 0 globals, caps known+required 0x7ffffffe);
//   - ABI probe: air_core_abi_version() is 5 and air_core_capabilities()
//     satisfies the ABI 5 known/required capability contract (ABI 4
//     and older cores fail closed);
//   - the committed .wasm.br twin brotli-decompresses to the exact plain bytes.
export function validateAuditCoreArtifact(plainBytes, brBytes, label = 'audit_core.wasm') {
  const fail = (code, message) => { throw new WxBuildError(message, code); };
  if (!plainBytes || typeof plainBytes.byteLength !== 'number' || plainBytes.byteLength === 0) {
    fail('WX_BUILD_INVALID_AUDIT_WASM', `${label}: plain audit core bytes are required`);
  }
  if (!brBytes || typeof brBytes.byteLength !== 'number' || brBytes.byteLength === 0) {
    fail('WX_BUILD_INVALID_AUDIT_WASM', `${label}.br: brotli twin bytes are required`);
  }
  let mod;
  try {
    mod = new WebAssembly.Module(plainBytes);
  } catch (e) {
    fail('WX_BUILD_AUDIT_CORE_INVALID', `${label}: failed to compile as a wasm module: ${e && e.message ? e.message : String(e)}`);
  }
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length !== 0) {
    fail('WX_BUILD_AUDIT_CORE_INVALID', `${label}: audit-core must be import-free, got ${imports.length} import(s)`);
  }
  const exportNames = WebAssembly.Module.exports(mod).map((entry) => entry.name);
  const exportNameSet = new Set(exportNames);
  let abiVersion = null;
  let capabilities;
  try {
    const instance = new WebAssembly.Instance(mod);
    if (typeof instance.exports.air_core_abi_version === 'function') {
      abiVersion = instance.exports.air_core_abi_version();
    }
    if (typeof instance.exports.air_core_capabilities === 'function') {
      capabilities = instance.exports.air_core_capabilities();
    }
  } catch (e) {
    fail('WX_BUILD_AUDIT_CORE_ABI', `${label}: audit-core ABI probe failed: ${e && e.message ? e.message : String(e)}`);
  }
  // M485: an explicit ABI probe result other than 5 (e.g. ABI 4) fails
  // closed with the typed ABI code; a probe-less module falls through to the
  // strict ABI 5 export-surface check (missing exports) and the trailing ABI
  // probe check.
  if (abiVersion !== null && abiVersion !== WX_WASM_CORE_ABI_VERSION) {
    fail('WX_BUILD_AUDIT_CORE_ABI', `${label}: air_core_abi_version() returned ${String(abiVersion)} (expected ${WX_WASM_CORE_SUPPORTED_ABI_VERSIONS.join(' or ')})`);
  }
  const contract = AUDIT_CORE_ABI_CONTRACT;
  const missing = contract.requiredExports.filter((name) => !exportNameSet.has(name));
  if (missing.length > 0) {
    fail('WX_BUILD_AUDIT_CORE_EXPORTS', `${label}: missing ${missing.length} required audit-core export(s): ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ', ...' : ''}`);
  }
  const unexpected = exportNames.filter((name) => !contract.allowedExports.has(name));
  if (unexpected.length > 0) {
    fail('WX_BUILD_AUDIT_CORE_EXPORTS', `${label}: unexpected export(s) outside the pinned audit-core ${contract.profile} profile: ${unexpected.join(', ')}`);
  }
  if (abiVersion !== WX_WASM_CORE_ABI_VERSION) {
    fail('WX_BUILD_AUDIT_CORE_ABI', `${label}: air_core_abi_version() returned ${String(abiVersion)} (expected ${WX_WASM_CORE_SUPPORTED_ABI_VERSIONS.join(' or ')})`);
  }
  if (typeof capabilities !== 'number' || !Number.isInteger(capabilities) || capabilities < 0 || capabilities > 0xffffffff) {
    fail('WX_BUILD_AUDIT_CORE_ABI', `${label}: air_core_capabilities() returned invalid mask ${String(capabilities)}`);
  }
  const mask = capabilities >>> 0;
  if ((mask & 1) !== 0 || (mask & ~contract.knownMask) !== 0) {
    fail('WX_BUILD_AUDIT_CORE_ABI', `${label}: air_core_capabilities() mask ${mask} violates known mask 0x${contract.knownMask.toString(16)}`);
  }
  if ((mask & contract.requiredMask) !== contract.requiredMask) {
    fail('WX_BUILD_AUDIT_CORE_ABI', `${label}: air_core_capabilities() mask ${mask} lacks required capability bits 0x${contract.requiredMask.toString(16)}`);
  }
  let decompressed;
  try {
    decompressed = brotliDecompressSync(brBytes);
  } catch (e) {
    fail('WX_BUILD_AUDIT_CORE_BR_INVALID', `${label}.br: brotli decompression failed: ${e && e.message ? e.message : String(e)}`);
  }
  const plainBuf = Buffer.from(plainBytes);
  if (decompressed.byteLength !== plainBuf.byteLength || !Buffer.from(decompressed).equals(plainBuf)) {
    fail('WX_BUILD_AUDIT_CORE_BR_MISMATCH', `${label}.br does not decompress to the shipped plain ${label} bytes`);
  }
  return {
    profile: contract.profile,
    exportCount: exportNames.length,
    expectedExportCount: contract.allowedCount,
    importCount: 0,
    abiVersion,
    capabilities: mask,
    decompressedBytes: decompressed.byteLength,
  };
}

function resolveAuditCoreWasmAssets(options, cwdAbs, existingAssets) {
  const relFromCwd = (abs) => toPosix(path.relative(cwdAbs, abs));
  const plainOverride = resolveCoreWasmOverride(options, 'core');
  const brOverride = resolveCoreWasmOverride(options, 'coreBr');
  const plainPath = plainOverride !== null
    ? path.resolve(cwdAbs, plainOverride)
    : auditCoreDistWasmPath('wasm');
  let brPath;
  if (brOverride !== null) brPath = path.resolve(cwdAbs, brOverride);
  else if (plainOverride !== null) brPath = `${plainPath}.br`;
  else brPath = auditCoreDistWasmPath('br');

  const defaultPlainBytes = readHostAssetFile(plainPath, "audit core wasm 'core'");
  const defaultBrBytes = readHostAssetFile(brPath, "audit core wasm 'core' brotli twin");
  const existingPlain = existingAssets.find((a) => a.dest.toLowerCase() === AUDIT_CORE_DIST.packagePath.toLowerCase()) || null;
  const existingBr = existingAssets.find((a) => a.dest.toLowerCase() === AUDIT_CORE_DIST.packageBrPath.toLowerCase()) || null;
  const effectivePlainBytes = existingPlain ? Buffer.from(existingPlain.bytes) : defaultPlainBytes;
  const effectiveBrBytes = existingBr ? Buffer.from(existingBr.bytes) : defaultBrBytes;
  const validation = validateAuditCoreArtifact(effectivePlainBytes, effectiveBrBytes, 'audit_core.wasm');

  const staged = [];
  if (!existingPlain) {
    staged.push({
      sourcePath: plainPath,
      dest: AUDIT_CORE_DIST.packagePath,
      bytes: defaultPlainBytes,
      logicalName: 'core',
      auditWasm: true,
      auditCore: true,
    });
  }
  if (!existingBr) {
    staged.push({
      sourcePath: brPath,
      dest: AUDIT_CORE_DIST.packageBrPath,
      bytes: defaultBrBytes,
      logicalName: 'core-br',
      auditWasm: true,
      auditCore: true,
      auditCoreBr: true,
    });
  }
  const coreMeta = {
    profile: validation.profile,
    validated: true,
    exports: validation.exportCount,
    expectedExports: validation.expectedExportCount,
    imports: validation.importCount,
    abiVersion: validation.abiVersion,
    capabilities: validation.capabilities,
    plain: {
      path: AUDIT_CORE_DIST.packagePath,
      source: existingPlain && existingPlain.sourcePath ? relFromCwd(existingPlain.sourcePath) : relFromCwd(plainPath),
      bytes: effectivePlainBytes.byteLength,
      sha256: sha256Hex(effectivePlainBytes),
    },
    br: {
      path: AUDIT_CORE_DIST.packageBrPath,
      source: existingBr && existingBr.sourcePath ? relFromCwd(existingBr.sourcePath) : relFromCwd(brPath),
      bytes: effectiveBrBytes.byteLength,
      sha256: sha256Hex(effectiveBrBytes),
      decompressedBytes: validation.decompressedBytes,
      matchesPlain: true,
    },
  };
  return { assets: staged, coreMeta };
}

function resolveAuditWasmAssets(options, cwdAbs, existingAssets) {
  const mode = auditWasmStagingMode(options);
  if (mode === 'none') return { assets: [], auditCoreMeta: null, mode };
  const { assets, coreMeta } = resolveAuditCoreWasmAssets(options, cwdAbs, existingAssets);
  return { assets, auditCoreMeta: coreMeta, mode };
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
  const { rawSources, rawDests } = validateWasmStagingInputs(options);
  const explicitAssets = rawSources.map((src, index) => {
    const canonical = assertCanonicalAuditWasmSource(src);
    if (rawDests.length > 0) {
      const requestedDest = validateWasmUrl(rawDests[index]);
      if (requestedDest !== canonical.dest) {
        throw new WxBuildError(
          `options.wasmUrl (--wasm-out) "${rawDests[index]}" does not match the canonical destination ${canonical.dest} for ${path.posix.basename(String(src).replace(/\\/g, '/'))} (only the canonical audit wasm paths ${CANONICAL_AUDIT_WASM_PATHS_LOWER.join(', ')} are allowed)`,
          'WX_BUILD_INVALID_WASM_URL',
        );
      }
    }
    const { abs, bytes } = loadHostAssetBytes(src, cwdAbs, 'options.wasmSource (--wasm)');
    return {
      sourcePath: abs,
      dest: canonical.dest,
      bytes,
      logicalName: canonical.logicalName,
      auditWasm: true,
      auditCore: true,
      ...(canonical.br ? { auditCoreBr: true } : {}),
    };
  });
  // M326: explicit canonical core assets occupy the canonical core slots;
  // staging fills any missing logical slot from crates/audit-core/dist.
  const auditStaging = resolveAuditWasmAssets(options, cwdAbs, explicitAssets);
  return {
    assets: [...explicitAssets, ...auditStaging.assets],
    auditCoreMeta: auditStaging.auditCoreMeta,
    auditWasmMode: auditStaging.mode,
  };
}

// M425/M341：引擎 bundle plan 阶段完成（读源 + 模块图 + 降级 + ES2018 复解析 + ES2018
// 校验）；任何缺失/非法输入都在 cleanWxBuildOutDir 之前抛错，旧产物与未标记
// 目录不留半成品。引擎 bundle 是唯一真实构建形态：未指定 entry 时使用默认入口
// tools/wx-build/engine-entry.mjs；只有显式 probeOnly 证据/测试构建返回 null。
function resolveEngineBundlePlan(options, cwdAbs) {
  const mode = resolveBuildMode(options);
  if (mode === 'probe-only') return null;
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
    bundle = bundleEngine({
      cwd: cwdAbs,
      entry: entryAbs,
      rootDir,
      attachGlobalKey: ENGINE_BUNDLE_GLOBAL_KEY,
    });
  } catch (e) {
    if (e instanceof EngineBundleError) throw new WxBuildError(e.message, e.code);
    throw e;
  }
  return {
    ...bundle,
    dest: ENGINE_BUNDLE_PACKAGE_PATH,
    entryAbs,
    subpackage: { name: ENGINE_BUNDLE_SUBPACKAGE_NAME, root: ENGINE_BUNDLE_SUBPACKAGE_ROOT },
    globalKey: ENGINE_BUNDLE_GLOBAL_KEY,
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
  const buildMode = resolveBuildMode(options);
  const probeOnly = buildMode === 'probe-only';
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
  const wasmPlan = collectWasmAssets(options, cwdAbs);
  const wasmAssets = wasmPlan.assets;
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
  const templateHtmlAsset = resolveTemplateHtmlAsset(options, templates, cwdAbs);
  const prebakedRules = resolvePrebakedRulesAsset(options, templates, templateHtmlAsset, cwdAbs);
  const bakedFontAsset = resolveBakedFontAsset(options, templates, fontAsset, subpackageFont, templateHtmlAsset, cwdAbs);
  const explicitFontAssets = collectFontAssets(options, templates, cwdAbs);
  let fontAssets = explicitFontAssets;
  let bakedFontAssetPlan = null;
  if (bakedFontAsset) {
    const dests = bakedFontAsset.gameIds.map((gameId) => `games/${gameId}/${WX_BUILD_AIR_FONT_ASSET_PATH}`);
    for (const dest of dests) {
      if (explicitFontAssets.some((asset) => asset.dest === dest)) {
        throw new WxBuildError(
          `options.fontAssets already declares "${dest}"; remove the explicit entry or disable auto-bake (options.fontAssetBake:false / --no-font-asset-bake)`,
          'WX_BUILD_INVALID_FONT_ASSET',
        );
      }
    }
    const rawExplicit = Array.isArray(options.fontAssets) ? options.fontAssets : [];
    fontAssets = collectFontAssets({
      ...options,
      fontAssets: [
        ...rawExplicit,
        ...bakedFontAsset.gameIds.map((gameId) => ({
          bytes: bakedFontAsset.bytes,
          fileName: WX_BUILD_AIR_FONT_ASSET_PATH,
          subpackage: gameId,
        })),
      ],
    }, templates, cwdAbs);
    bakedFontAssetPlan = { ...bakedFontAsset, dests };
  }
  const engineBundle = resolveEngineBundlePlan(options, cwdAbs);
  const subpackages = templates.map((t) => ({ name: t.gameId, root: `games/${t.gameId}` }));
  if (engineBundle) {
    subpackages.push({ name: WX_BUILD_ENGINE_SUBPACKAGE.name, root: WX_BUILD_ENGINE_SUBPACKAGE.root });
  }
  const hasAuditWasmAsset = wasmAssets.some((a) => a.auditWasm === true
    || a.dest.toLowerCase() === WX_ENTRY_AUDIT_CORE_WASM_PATHS.core.toLowerCase()
    || a.dest.toLowerCase() === WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr.toLowerCase());
  if (hasAuditWasmAsset) {
    subpackages.push({ name: WX_BUILD_WASM_SUBPACKAGE.name, root: WX_BUILD_WASM_SUBPACKAGE.root });
  }
  assertUniqueAssetDestinations([
    ...wasmAssets.map((asset, index) => ({ dest: asset.dest, label: `options.wasmUrl[${index}] (--wasm-out)` })),
    ...(fontPath ? [{ dest: fontPath, label: 'options.fontPath (--font-out)' }] : []),
    ...(subpackageFontPath ? [{ dest: subpackageFontPath, label: 'options.subpackageFontPath (--subpackage-font)' }] : []),
    ...fontAssets.map((asset, index) => ({ dest: asset.dest, label: bakedFontAssetPlan && bakedFontAssetPlan.dests.includes(asset.dest) ? `baked fontAsset (${asset.dest})` : `options.fontAssets[${index}]` })),
    ...(engineBundle ? [{ dest: engineBundle.dest, label: 'shared engine bundle' }] : []),
    ...(prebakedRules ? templates.flatMap((t) => [
      { dest: `games/${t.gameId}/${WX_BUILD_AIR_RULES_PATH}`, label: 'precompiled rules (APR1)' },
      { dest: `games/${t.gameId}/${WX_BUILD_AIR_KEYFRAMES_PATH}`, label: '@keyframes sidecar' },
    ]) : []),
  ]);
  const assetSources = [
    ...wasmAssets.filter((a) => a.sourcePath).map((a) => a.sourcePath),
    fontAsset ? fontAsset.sourcePath : null,
    subpackageFont && subpackageFont.sourcePath ? subpackageFont.sourcePath : null,
    ...fontAssets.map((a) => a.sourcePath),
    templateHtmlAsset && templateHtmlAsset.sourcePath ? templateHtmlAsset.sourcePath : null,
    prebakedRules && prebakedRules.inputPath ? prebakedRules.inputPath : null,
    bakedFontAssetPlan ? bakedFontAssetPlan.fontSourcePath : null,
    bakedFontAssetPlan && bakedFontAssetPlan.siteDirPath ? bakedFontAssetPlan.siteDirPath : null,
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
    bakedFontAsset: bakedFontAssetPlan,
    templateHtmlAsset,
    prebakedRules,
    subpackages,
    stageAuditWasm: wasmPlan.auditWasmMode !== 'none',
    auditWasmMode: wasmPlan.auditWasmMode,
    auditCore: wasmPlan.auditCoreMeta,
    engineBundle,
    buildMode,
    probeOnly,
    templates,
    runGate: options.runGate !== false,
    force: options.force === true,
  };
}

export function buildWxPackage(options = {}) {
  const plan = planWxBuild(options);
  const outDir = plan.outDir;
  // M58: resolve cwd once for the whole write/manifest phase. Previously every
  // copied-asset / manifest source path re-ran path.resolve(options.cwd ...)
  // (7 sites); values are identical because options.cwd cannot change mid-build.
  const cwdAbs = path.resolve(options.cwd || process.cwd());
  const relFromCwd = (q) => toPosix(path.relative(cwdAbs, q));

  // 1) 先对全部模板校验并载入字节（非法 AIR1 在写任何文件之前即拒绝，
  //    outDir 不留半成品）。2) 校验通过后只删除已知生成项并重写，
  //    避免同目录重建残留旧分包污染包体门（P2-1：不递归删 outDir 本体）。
  const loadedTemplates = plan.templates.map((item) => ({
    item,
    bytes: loadTemplateBytes(item, options),
  }));

  // 仅声明包内路径（无宿主源）的字体资产必须在清理/写入前就存在于 outDir，
  // 否则整单拒绝且旧产物原样保留（clean 不删未知资产文件，故此校验可达）。
  // M326: wasm 无 declared-only 形态（只允许规范核心对或显式核心覆盖）。
  const declaredOnlyAssets = [];
  if (plan.fontPath && !plan.fontAsset) declaredOnlyAssets.push([plan.fontPath, 'options.fontPath']);
  for (const [declared, label] of declaredOnlyAssets) {
    const abs = path.join(outDir, declared);
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch (e) {
      throw new WxBuildError(`${label} "${declared}" has no asset in the generated package (pass --font with a host file, or place the file at that package path before building)`, 'WX_BUILD_ASSET_NOT_IN_PACKAGE');
    }
    if (!stat.isFile()) throw new WxBuildError(`${label} "${declared}" is not a file in the generated package`, 'WX_BUILD_ASSET_NOT_IN_PACKAGE');
  }

  cleanWxBuildOutDir(outDir, plan.force === true);

  // game.json 不得写空 workers 键：模拟器对 workers:"" 以 code 10009 拒绝
  //（M286 实测 B2）。workers 已在 planWxBuild 中校验（R2 P2-1）；默认只写
  // deviceOrientation + subpackages，仅显式非空 workers 时写入键。
  const manifest = {
    deviceOrientation: 'portrait',
    subpackages: plan.subpackages.map((s) => ({ name: s.name, root: s.root })),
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
    copiedAssets.push({ kind: 'wasm', source: relFromCwd(wasmAsset.sourcePath), dest: wasmAsset.dest, bytes: wasmAsset.bytes.byteLength });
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
        : relFromCwd(plan.fontAsset.sourcePath),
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
        : relFromCwd(plan.subpackageFont.sourcePath),
      dest: plan.subpackageFont.dest,
      bytes: plan.subpackageFont.bytes.byteLength,
    });
  }
  // M1460: FontAsset blobs (.faf1 / *.fontasset) land ONLY under their target
  // subpackage root games/<id>/… — never the main package (§3.4-3/§3.3.3).
  const bakedFontAsset = plan.bakedFontAsset || null;
  const bakedFontAssetDests = new Set(bakedFontAsset ? bakedFontAsset.dests : []);
  const bakedFontAssetFields = () => (bakedFontAsset ? {
    format: bakedFontAsset.format,
    formatVersion: bakedFontAsset.formatVersion,
    baked: true,
    codePointCount: bakedFontAsset.codePointCount,
    codePoints: bakedFontAsset.codePoints.slice(),
    glyphCount: bakedFontAsset.glyphCount,
    coverageIntervalCount: bakedFontAsset.coverageIntervalCount,
    coverageProbedCount: bakedFontAsset.coverageProbedCount,
    kernScope: bakedFontAsset.kernScope,
    kernPairCount: bakedFontAsset.kernPairCount,
    kernPoolSize: bakedFontAsset.kernPoolSize,
    unitsPerEm: bakedFontAsset.unitsPerEm,
    fontSizePx: bakedFontAsset.fontSizePx,
    fontHash: bakedFontAsset.fontHash,
    charsetSource: bakedFontAsset.charsetSource,
    fontSource: bakedFontAsset.fontSource,
  } : {});
  const fontAssetManifest = [];
  for (const asset of plan.fontAssets || []) {
    writeBytesFile(path.join(outDir, asset.dest), asset.bytes);
    written.push(asset.dest);
    const isBaked = bakedFontAssetDests.has(asset.dest);
    const source = isBaked
      ? bakedFontAsset.source
      : (asset.sourcePath
        ? relFromCwd(asset.sourcePath)
        : '(bytes)');
    copiedAssets.push({ kind: 'font-asset', source, dest: asset.dest, bytes: asset.bytes.byteLength });
    const manifestEntry = {
      fileName: asset.fileName,
      gameId: asset.gameId,
      subpackage: asset.gameId,
      packagePath: asset.dest,
      bytes: asset.bytes.byteLength,
      sha256: sha256Hex(asset.bytes),
      source,
    };
    if (isBaked) Object.assign(manifestEntry, bakedFontAssetFields());
    fontAssetManifest.push(manifestEntry);
  }
  if (plan.engineBundle) {
    writeTextFile(path.join(outDir, plan.engineBundle.dest), plan.engineBundle.code);
    written.push(plan.engineBundle.dest);
  }
  // Phase E: the dedicated audit-wasm subpackage carries both canonical audit
  // wasm files; its root game.js holds a tiny marker so WeChat subpackage load
  // semantics are uniform (auto-executed, side-effect free).
  if (plan.subpackages.some((s) => s.name === WX_BUILD_WASM_SUBPACKAGE.name)) {
    const wasmEntry = `${WX_BUILD_WASM_SUBPACKAGE.root}/game.js`;
    writeTextFile(path.join(outDir, wasmEntry), "'use strict';\n// audit wasm subpackage entry (generated): wasm assets only; auto-executed by wx.loadSubpackage.\nmodule.exports = {};\n");
    written.push(wasmEntry);
  }

  const air1Manifest = [];
  for (const { item, bytes } of loadedTemplates) {
    const binRel = `games/${item.gameId}/package.bin`;
    writeBytesFile(path.join(outDir, binRel), bytes);
    written.push(binRel);
    const entryRel = `games/${item.gameId}/game.js`;
    writeTextFile(path.join(outDir, entryRel), subpackageGameJs(item.gameId, Boolean(plan.engineBundle)));
    written.push(entryRel);
    let templateHtmlManifest = null;
    if (plan.templateHtmlAsset) {
      const templateRel = `games/${item.gameId}/${WX_BUILD_AIR_TEMPLATE_PATH}`;
      writeBytesFile(path.join(outDir, templateRel), plan.templateHtmlAsset.bytes);
      written.push(templateRel);
      templateHtmlManifest = {
        relPath: templateRel,
        bytes: plan.templateHtmlAsset.bytes.byteLength,
        source: plan.templateHtmlAsset.source,
      };
    }
    let precompiledRulesManifest = null;
    if (plan.prebakedRules) {
      const rulesRel = `games/${item.gameId}/${WX_BUILD_AIR_RULES_PATH}`;
      writeBytesFile(path.join(outDir, rulesRel), plan.prebakedRules.bytes);
      written.push(rulesRel);
      const keyframesRel = `games/${item.gameId}/${WX_BUILD_AIR_KEYFRAMES_PATH}`;
      writeBytesFile(path.join(outDir, keyframesRel), plan.prebakedRules.keyframesBytes);
      written.push(keyframesRel);
      precompiledRulesManifest = {
        format: plan.prebakedRules.format,
        formatVersion: plan.prebakedRules.formatVersion,
        relPath: rulesRel,
        bytes: plan.prebakedRules.bytes.byteLength,
        sha256: plan.prebakedRules.sha256,
        ruleCount: plan.prebakedRules.ruleCount,
        diagnosticsCount: plan.prebakedRules.diagnosticsCount,
        sourceCssSha256: plan.prebakedRules.sourceCssSha256,
        source: plan.prebakedRules.source,
        keyframes: {
          format: plan.prebakedRules.keyframesFormat,
          version: 1,
          relPath: keyframesRel,
          bytes: plan.prebakedRules.keyframesBytes.byteLength,
          sha256: plan.prebakedRules.keyframesSha256,
          keyframesCount: plan.prebakedRules.keyframesCount,
        },
      };
    }
    const fontAssetManifestEntry = bakedFontAsset && bakedFontAsset.gameIds.includes(item.gameId)
      ? {
        ...bakedFontAssetFields(),
        relPath: `games/${item.gameId}/${WX_BUILD_AIR_FONT_ASSET_PATH}`,
        bytes: bakedFontAsset.bytes.byteLength,
        sha256: bakedFontAsset.sha256,
        source: bakedFontAsset.source,
      }
      : null;
    air1Manifest.push({
      gameId: item.gameId,
      source: item.synthetic ? '(synthetic)' : relFromCwd(item.sourcePath),
      relPath: binRel,
      bytes: bytes.byteLength,
      templateHtml: templateHtmlManifest,
      precompiledRules: precompiledRulesManifest,
      fontAsset: fontAssetManifestEntry,
    });
  }

  const marker = {
    schema: WX_BUILD_MARKER_SCHEMA,
    tool: 'tools/wx-build/build-wx.mjs',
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
      || (wasmAsset.dest === WX_ENTRY_AUDIT_CORE_WASM_PATHS.core ? 'core'
        : wasmAsset.dest === WX_ENTRY_AUDIT_CORE_WASM_PATHS.coreBr ? 'core-br' : null);
    const entry = {
      logicalName,
      packagePath: wasmAsset.dest,
      dest: wasmAsset.dest,
      path: wasmAsset.dest,
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
      source: wasmAsset.sourcePath
        ? relFromCwd(wasmAsset.sourcePath)
        : '(declared-only)',
      // Only assets build-wx staged itself (auditWasm:true set in plan)
      // carry the strict-placement flag; caller-supplied probe wasm keeps
      // historical sizing-only gating in build-wx's own package gate.
      auditWasm: wasmAsset.auditWasm === true,
      ...(wasmAsset.auditCore === true ? { auditCore: true } : {}),
    };
    wasmFiles.push(entry);
  }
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
    auditCore: plan.auditCore ? { ...plan.auditCore } : null,
    // M341: the only real build is engine-bundle + canonical core; probe-only
    // builds (evidence/test) are gated behind explicit options.probeOnly.
    buildMode: plan.buildMode,
    probeOnly: plan.probeOnly === true,
    auditWasm: {
      stageAuditWasm: plan.stageAuditWasm === true,
      stagingMode: plan.auditWasmMode,
      corePaths: { ...WX_ENTRY_AUDIT_CORE_WASM_PATHS },
    },
  };
  if (plan.engineBundle) {
    buildInfo.engineBundle = {
      schemaVersion: plan.engineBundle.schemaVersion,
      evidenceLayer: plan.engineBundle.evidenceLayer,
      targetEcmaVersion: plan.engineBundle.targetEcmaVersion,
      dest: plan.engineBundle.dest,
      entry: plan.engineBundle.entryRel,
      subpackage: plan.engineBundle.subpackage,
      globalKey: plan.engineBundle.globalKey,
      bytes: plan.engineBundle.bytes,
      sha256: plan.engineBundle.sha256,
      moduleCount: plan.engineBundle.moduleCount,
      loadedModuleCount: plan.engineBundle.loadedModuleCount,
      prunedModuleCount: plan.engineBundle.prunedModuleCount,
      downgrades: plan.engineBundle.downgrades,
      modules: plan.engineBundle.modules,
    };
  }
  buildInfo.templateHtml = plan.templateHtmlAsset
    ? {
      source: plan.templateHtmlAsset.source,
      bytes: plan.templateHtmlAsset.bytes.byteLength,
      paths: plan.templates.map((t) => `games/${t.gameId}/${WX_BUILD_AIR_TEMPLATE_PATH}`),
    }
    : null;
  buildInfo.fontAsset = bakedFontAsset
    ? {
      ...bakedFontAssetFields(),
      source: bakedFontAsset.source,
      bytes: bakedFontAsset.bytes.byteLength,
      sha256: bakedFontAsset.sha256,
      paths: bakedFontAsset.gameIds.map((gameId) => `games/${gameId}/${WX_BUILD_AIR_FONT_ASSET_PATH}`),
    }
    : null;
  buildInfo.precompiledRules = plan.prebakedRules
    ? {
      format: plan.prebakedRules.format,
      formatVersion: plan.prebakedRules.formatVersion,
      source: plan.prebakedRules.source,
      bytes: plan.prebakedRules.bytes.byteLength,
      sha256: plan.prebakedRules.sha256,
      ruleCount: plan.prebakedRules.ruleCount,
      skippedCount: plan.prebakedRules.skippedCount,
      diagnosticsCount: plan.prebakedRules.diagnosticsCount,
      diagnostics: plan.prebakedRules.diagnostics.map((d) => ({ ...d })),
      sourceCssSha256: plan.prebakedRules.sourceCssSha256,
      paths: plan.templates.map((t) => `games/${t.gameId}/${WX_BUILD_AIR_RULES_PATH}`),
      keyframes: {
        format: plan.prebakedRules.keyframesFormat,
        version: 1,
        bytes: plan.prebakedRules.keyframesBytes.byteLength,
        sha256: plan.prebakedRules.keyframesSha256,
        keyframesCount: plan.prebakedRules.keyframesCount,
        paths: plan.templates.map((t) => `games/${t.gameId}/${WX_BUILD_AIR_KEYFRAMES_PATH}`),
      },
    }
    : null;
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
      : relFromCwd(plan.subpackageFont.sourcePath);
    buildInfo.subpackageFont = {
      gameId: plan.subpackageFont.gameId,
      dest: plan.subpackageFont.dest,
      source: sfSource,
      bytes: plan.subpackageFont.bytes.byteLength,
      sha256: crypto.createHash('sha256').update(plan.subpackageFont.bytes).digest('hex'),
    };
    if (plan.subpackageFont.generated) buildInfo.subpackageFont.variant = plan.subpackageFont.generated;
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
    probeOnly: false,
    wasmSources: [],
    wasmUrls: [],
    fontSource: null,
    fontPath: null,
    probeFont: null,
    subpackageFontPath: null,
    subpackageFontSource: null,
    subpackageProbeFont: null,
    templateHtmlSource: null,
    siteDir: null,
    engineEntry: null,
    engineBundle: false,
    fontAssetBake: null,
    fontAssetExtraChars: null,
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
    if (arg === '--probe-only') { options.probeOnly = true; continue; }
    if (arg === '--no-gate') { options.noGate = true; continue; }
    if (arg === '--force') { options.force = true; continue; }
    if (arg === '--font-asset-bake') {
      if (options.fontAssetBake === false) throw new Error('option --font-asset-bake cannot be combined with --no-font-asset-bake');
      options.fontAssetBake = true;
      continue;
    }
    if (arg === '--no-font-asset-bake') {
      if (options.fontAssetBake === true) throw new Error('option --no-font-asset-bake cannot be combined with --font-asset-bake');
      options.fontAssetBake = false;
      continue;
    }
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
    if (flag === '--ir' || flag === '--templates' || flag === '--out' || flag === '--game' || flag === '--appid' || flag === '--wasm' || flag === '--wasm-out' || flag === '--font' || flag === '--font-out' || flag === '--probe-font' || flag === '--subpackage-font' || flag === '--subpackage-font-source' || flag === '--subpackage-probe-font' || flag === '--template-html' || flag === '--site' || flag === '--font-asset-extra-chars') {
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
        // M326：--wasm 可重复，但只允许规范核心源 basename（audit_core.wasm[.br]）。
        options.wasmSources.push(value);
      } else if (flag === '--wasm-out') {
        // 与 --wasm 按出现顺序位置配对，且必须是匹配的规范核心目标路径。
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
      } else if (flag === '--template-html') {
        if (options.templateHtmlSource) throw new Error('option --template-html may be specified only once');
        options.templateHtmlSource = value;
      } else if (flag === '--site') {
        if (options.siteDir) throw new Error('option --site may be specified only once');
        options.siteDir = value;
      } else if (flag === '--font-asset-extra-chars') {
        if (options.fontAssetExtraChars) throw new Error('option --font-asset-extra-chars may be specified only once');
        options.fontAssetExtraChars = value;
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
  if (options.probeOnly && (options.engineEntry || options.engineBundle !== false)) {
    throw new Error('option --probe-only (explicit evidence/test probe-only build) cannot be combined with --engine-entry or --engine-bundle');
  }
  if (options.wasmUrls.length > 0 && options.wasmSources.length > 0 && options.wasmUrls.length !== options.wasmSources.length) {
    throw new Error(`option --wasm-out must be given once per --wasm (got ${options.wasmUrls.length} destination(s) for ${options.wasmSources.length} source(s))`);
  }
  // M341: the M288 single-value wasmSource/wasmUrl compat aliases are retired;
  // only the array forms wasmSources/wasmUrls are exposed.
  return options;
}

export function usageText() {
  const coreRequiredCount = AUDIT_CORE_REQUIRED_EXPORTS.length;
  const coreAllowedCount = AUDIT_CORE_EXPORTS.length;
  const coreFunctionCount = AUDIT_CORE_REQUIRED_EXPORTS.filter((name) => name !== 'memory').length;
  const coreMemoryCount = coreRequiredCount - coreFunctionCount;
  const coreCapMask = `0x${WX_WASM_CORE_CAPABILITY_MASK.toString(16)}`;
  return [
    'Usage:',
    '  node tools/wx-build/build-wx.mjs --ir <path.air1> [--game <id>] [--out <dir>] [--appid <id>] [--wasm <audit_core.wasm[.br]> [--wasm-out <audit-wasm/audit_core.wasm[.br]>]]... [--font <host.ttf> | --probe-font minimal] [--font-out <pkg.ttf>] [--subpackage-font <games/<id>/fonts/<name>.ttf> (--subpackage-font-source <host.ttf> | --subpackage-probe-font minimal)] [--template-html <host.html>] [--site <dir>] [--engine-entry <host.mjs> | --engine-bundle [<host.mjs>]] [--probe-only] [--force]',
    '  node tools/wx-build/build-wx.mjs --templates <dir> [--out <dir>] [--probe-only] [--force]',
    '  node tools/wx-build/build-wx.mjs --synthetic [--game <id>] [--out <dir>] [--probe-only] [--force]',
    '',
    'Build modes (M341): the DEFAULT build is the ONLY real build: engine bundle',
    '(audit-engine/game.js, default entry tools/wx-build/engine-entry.mjs) + the',
    'canonical unified core pair (audit-wasm/audit_core.wasm + .wasm.br).',
    'Probe-only builds (no engine bundle, stub subpackage factory, probe-only',
    'launcher, wasm-free unless canonical core explicitly requested) are retired',
    'as the production default and exist only behind the explicit evidence/test',
    'flag --probe-only (options.probeOnly:true). --probe-only cannot be combined',
    'with --engine-entry/--engine-bundle; options.engineBundle:false and',
    'stageAuditWasm:false are rejected (use --probe-only for a probe build).',
    'buildInfo.buildMode is "engine-bundle" or "probe-only" (buildInfo.probeOnly).',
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
    'Canonical audit wasm staging (M326 strict allowlist, final form): the ONLY',
    'wasm build-wx stages is the canonical unified core pair at the runtime',
    'loader paths audit-wasm/audit_core.wasm + audit-wasm/audit_core.wasm.br,',
    'sourced from crates/audit-core/dist or an explicit core override',
    '(options.auditWasmOverrides {core, coreBr} / coreWasmPath / coreBrWasmPath).',
    `Every default real build (engine bundle) always stages ONLY that pair and`,
    `validates the ABI v${WX_WASM_CORE_ABI_VERSION} export surface (${coreRequiredCount} required /`,
    `${coreAllowedCount} allowed = ${coreFunctionCount} functions + ${coreMemoryCount} memory, caps`,
    `${coreCapMask}) / 0 imports / core ABI / byte-identical .wasm.br twin fail-closed in plan; stageAuditWasm:false is`,
    'rejected in real builds. --probe-only evidence/test builds stage no wasm',
    'unless the canonical core is explicitly requested (stageAuditWasm:true, a',
    'core override, or canonical --wasm sources). --wasm <host-file> may only name the',
    'canonical core artifacts (basenames audit_core.wasm / audit_core.wasm.br);',
    '--wasm may be REPEATED for the plain + .br pair and --wasm-out must match',
    'the canonical destination for each source (omitting --wasm-out maps the',
    'canonical basenames to audit-wasm/audit_core.wasm[.br]). Any other wasm',
    'source, destination or wasmUrl is rejected fail-closed with',
    'WX_BUILD_INVALID_WASM_URL (declared-only wasmUrl staging is not allowed);',
    'audit wasm never ships in the main package.',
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
    'copy and declared-only (fontPath) modes. The',
    'launcher only calls WXWebAssembly.instantiate / wx.loadFont when the',
    'respective asset was placed in the package; without one it logs',
    '"probe wasm skipped"/"probe loadFont skipped" and never triggers a',
    'simulator ENOENT error line. The wasm probe runs at most once (engine-bundle',
    'builds at engine boot after the audit-wasm subpackage loads; probe-only',
    'builds on the first game subpackage success) and never re-instantiates the',
    'canonical core pair on every game subpackage load. A missing host asset file is rejected',
    'before anything is written. (Direct options: wasmSources is an array of',
    'canonical audit core host paths and wasmUrls an array of canonical',
    'audit wasm package paths; the single-value wasmSource/wasmUrl M288 compat',
    'aliases are retired. fontSource is a host path; fontPath is a',
    'package destination.)',
    '',
    'Engine bundle (M425/M1491 Phase E AIR1 cutover; default real build M341):',
    '--engine-entry <host.mjs> (or --engine-bundle [<host.mjs>], default entry',
    'tools/wx-build/engine-entry.mjs) statically bundles the ESM module',
    'graph into the audit-engine subpackage root at audit-engine/game.js as',
    'a CommonJS-compatible ES2018 script (zero third-party deps; ??,',
    'optional chaining, optional catch binding and BigInt literals are',
    'lowered, the output is re-parsed as ES2018, pure re-export barrels are',
    'pruned to the used names and cyclic ESM bindings are applied lazily).',
    'The bundle attaches its export namespace at global slot',
    '__AUDIT_WX_AIR_ENGINE__ (GameGlobal) so the tiny',
    'main-package launcher can reach createWxEntry/createWxAirBoot without',
    'any require across subpackages. Missing engine entry/imports, non-',
    'relative imports, dynamic import()/import.meta and unsupported',
    'post-ES2018 syntax fail closed in planWxBuild before any output is',
    'cleaned or written. With an engine bundle the main launcher loads the',
    'audit-engine subpackage (auto-executed bundle) and the audit-wasm',
    'subpackage (canonical staged single unified core audit_core.wasm +',
    'audit_core.wasm.br under the strict canonical wasm staging allowlist; any',
    'other wasm source/destination is rejected fail-closed), runs the shared',
    'AIR1 engine-level zero-template boot prewarm (bootWxAuditEngine:',
    'wx-wasm-loader audit-core profile single instantiation of the',
    `ABI v${WX_WASM_CORE_ABI_VERSION} unified core (${coreRequiredCount} required exports); plain .wasm first, .wasm.br twin fallback,`,
    'fail-closed on missing both / ABI mismatch; no kernel session, no',
    'templates) and logs "[audit-wx-engine] boot prewarm ok bootPrewarmMs=...',
    'wasmCoreMs=... moduleLoadMs=... clock=..."; only then does it load',
    'game subpackages. On each game subpackage load success it',
    'boots the shared AIR1 stack via engine.createWxEntry(...).bootGame()',
    '(reads baked games/<id>/template.html + optional packaged font bytes,',
    'same VirtualDocument contract as Web), renders one frame and logs',
    '"[audit-wx-engine] air boot ok game=<id> drawCalls=<n> ... stack=air1"',
    'or a structured air boot failed line; failures never forge an ok line.',
    'Subpackage games/<id>/game.js exports a thin AIR1 factory',
    '(gameId/root/engine/createEntry/loadSubpackage/boot/createGame) that',
    'resolves the engine from the global slot lazily and never requires',
    'across subpackages. The engine bundle + audit-wasm subpackage are the',
    'default for every build; only the explicit --probe-only evidence/test',
    'build emits the probe-only launcher and stub factory (M288 probe lines',
    'still run inside the default launcher for L3 evidence).',
    'Output layout (default out/wx-build/, gitignored; Phase E M1491):',
    '  game.json / project.config.json / game.js (tiny main package launcher) +',
    '  wx-build.marker.json (marks a directory as a wx-build output)',
    '  audit-engine/game.js (default real build; shared AIR1 engine bundle,',
    '  auto-executed on wx.loadSubpackage; absent only with --probe-only)',
    '  audit-wasm/audit_core.wasm + audit-wasm/audit_core.wasm.br (default real',
    '  build; probe-only stages the pair only on explicit canonical core request)',
    '  (+ audit-wasm/game.js marker; the only allowed wasm paths, never main)',
    '  games/<id>/package.bin (AIR1 bytes, uncompressed) + games/<id>/game.js +',
    '  games/<id>/template.html (baked AIR1 HTML document; synthetic default or',
    '  --template-html <host.html>) + games/<id>/rules.apr1 (Phase F precompiled',
    '  APR1 rule table, auto-baked from the template / --site <dir> / explicit',
    '  options.precompiledRules) + games/<id>/keyframes.json (@keyframes sidecar;',
    '  bootGame reads both fail-closed and never silently falls back to CSS text)',
    '  games/<id>/fonts/<name>.ttf (only with --subpackage-font) + optional',
    '  main-package --font/--probe-font asset',
    '  games/<id>/font.faf1 (Phase F F-4 FontAsset: auto-baked with the real',
    '  shaper wasm from a host TTF font source (--subpackage-font-source or',
    '  --font) + the --site <dir> charset scan (static text + printable ASCII;',
    '  --font-asset-extra-chars <chars> unions extra characters; --font-asset-bake',
    '  enables template-text charset when no --site is given;',
    '  --no-font-asset-bake disables auto-bake). Missing glyph coverage or bake',
    '  errors fail the build closed. bootGame requires it fail-closed and injects',
    '  fontAsset/fontAssetFamily/strictFontAsset; the legacy .ttf fontPath/',
    '  fontFaces metrics path and allowCssTextCompile fallback are removed)',
    '',    '--out safety: the target must not equal the working directory, be the',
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
      probeOnly: opts.probeOnly === true ? true : undefined,
      wasmSources: opts.wasmSources.length ? opts.wasmSources : undefined,
      wasmUrls: opts.wasmUrls.length ? opts.wasmUrls : undefined,
      fontSource: opts.fontSource,
      fontPath: opts.fontPath,
      probeFont: opts.probeFont || undefined,
      subpackageFontPath: opts.subpackageFontPath || undefined,
      subpackageFontSource: opts.subpackageFontSource || undefined,
      subpackageProbeFont: opts.subpackageProbeFont || undefined,
      templateHtmlSource: opts.templateHtmlSource || undefined,
      siteDir: opts.siteDir || undefined,
      fontAssetBake: opts.fontAssetBake === null ? undefined : opts.fontAssetBake,
      fontAssetExtraChars: opts.fontAssetExtraChars || undefined,
      engineEntry: opts.engineEntry || undefined,
      engineBundle: opts.engineBundle === false ? undefined : opts.engineBundle,
      outDir: opts.outDir || DEFAULT_OUT_DIR,
      force: opts.force === true,
      runGate: !opts.noGate,
    });
    stdout.write(`[wx-build] wrote ${buildInfo.files.length} file(s) to ${buildInfo.outDir}\n`);
    stdout.write(`  build mode: ${buildInfo.buildMode}${buildInfo.probeOnly ? ' (explicit evidence/test probe-only build: no engine bundle)' : ' (engine bundle + canonical core)'}\n`);
    for (const f of buildInfo.air1) {
      stdout.write(`  air1 ${f.gameId}: ${f.bytes} B -> ${f.relPath} (source: ${f.source})\n`);
    }
    if (buildInfo.engineBundle) {
      const e = buildInfo.engineBundle;
      const dg = e.downgrades;
      stdout.write(`  engine bundle: ${e.dest} ${e.bytes} B sha256=${e.sha256} modules=${e.moduleCount} downgraded=??:${dg.nullishCoalescing}/?.:${dg.optionalChaining}/catch:${dg.optionalCatchBinding}/bigint:${dg.bigintLiteral}\n`);
      stdout.write(`  engine boot: launcher loads subpackages ${WX_BUILD_ENGINE_SUBPACKAGE.name} (${e.dest} -> global ${e.globalKey || WX_BUILD_ENGINE_GLOBAL_KEY}) + ${WX_BUILD_WASM_SUBPACKAGE.name} and runs AIR1 zero-template boot prewarm before game subpackages (M1491; bootPrewarmMs disclosed separately)\n`);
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
