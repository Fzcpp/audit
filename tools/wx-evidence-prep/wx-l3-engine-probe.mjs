#!/usr/bin/env node
// 微信小游戏 L3 模拟器引擎探针取证脚本（M436 初版，M448 真实环境修复）。
//
// 依据 docs/07 §8.2 四层证据铁律：本脚本只产出 [证据层级: L3-模拟器]
// （[L3-模拟器]）口径的模拟器观察；模拟器数字不作性能门，不构成真机结论。
//
// 行为约定：
// - 纯 Node、零第三方依赖；runner / sleep / nowMs / fileExists / isDirectory / now 均可注入，
//   测试用 fake runner，不启动真实微信开发者工具模拟器。
// - 给定绝对 project 目录、out 目录与过滤 pattern(s)，按固定顺序调用 wechatide CLI
//   （长路径形态；--wechatide > WECHATIDE_CLI / WECHATIDE_PATH > 默认长路径），
//   每步原始 stdout/stderr 原样落盘到 out 目录（<id>.out / <id>.err，多命令步骤为
//   <id>-<序号>.out / <id>-<序号>.err，就绪轮询为 <id>-ready-<轮次>-<序号>.out/.err），
//   再解析写 summary.json。
// - M448 真实 CLI 语义：wechatide 0.4.2 的 get_simulator_console --command 是字面量
//   substring 匹配器，只支持独立 -n / -i，不支持 -E / 组合 flag / | 交替 / 多 -e。
//   因此所有 console 命令只用字面量 substring（可带单个 -n 或 -i），多个过滤词与错误词
//   拆成多条独立调用并在客户端合并结果（不生成任何 -E/-iE/-in/|/多 -e 命令）。
//   实测 grep -n 命中返回 `N:["[level]","message"]` 字符串，grep -i 命中返回 JSON 数组
//   `["[level]","message"]`（无行号、非字符串），无命中返回 ""；parseConsoleResult 将两种
//   形态统一归一化为 console 行。
// - M448 就绪重试：open / refresh 成功后轮询 console 过滤命令，直到捕捉到期待的正向
//   证据行或超时（有界重试 + 指数退避，记录尝试次数、每轮缺失项与耗时），不再一次性固定 sleep。
// - M448 正向证据门控（fail-closed）：ok 必须同时要求 audit-wx-build / audit-wx-engine
//   行、probe wasm instantiate ok、probe loadFont family=<非空>、boot prewarm ok 等正向证据齐全；
//   零正向证据记 no-positive-evidence，部分缺失记 positive-evidence-incomplete，不提供
//   任何跳过正向证据门的开关。另保留 fail-closed 条件：缺 wechatide CLI、工程目录不存在、
//   登录过期/状态未知/版本失配、命令非零退出、spawn 错误、JSON 解析失败、结果 success!==true、
//   console error 行非空、截图未落盘/为空/越界、负向探针信号（probe wasm unavailable/error/
//   instantiate failed、probe loadFont unavailable/error/family=null、mount failed）出现。
// - M341 构建前提（probe-only 退役为生产默认）：被探工程须由 tools/wx-build/build-wx.mjs
//   的默认真实构建（engine bundle + canonical core，同时输出 [audit-wx-build] 探针行与
//   [audit-wx-engine] boot prewarm 行）产出；显式 --probe-only 证据探针构建没有
//   audit-wx-engine/boot prewarm 行，无法满足正向证据门。本脚本只做模拟器取证，不构建工程。
// - 仅写调用方指定的 out 目录；拒绝 out 落在 audit/reports 下（大小写不敏感）、拒绝 out 等于或
//   位于 project 目录内；不写 reports JSON、不改任何跟踪文件、不触碰 project 目录。
//
// 用法见 formatUsage()。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SUMMARY_SCHEMA = 'audit-wx-l3-engine-probe/1';
export const TOOL_NAME = 'wx-l3-engine-probe';
export const DEFAULT_WECHATIDE_CLI = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\wechatide.cmd';
export const WECHATIDE_CLIENT = 'dsh';
export const DEFAULT_SKILL_VERSION = '0.4.2';
export const DEFAULT_FILTERS = Object.freeze(['audit-wx-build', 'audit-wx-engine']);
export const DEFAULT_ERROR_TERMS = Object.freeze([
  'error',
  'exception',
  'TypeError',
  'ReferenceError',
  'Uncaught',
  'RET_NOT_EXISTS',
  'warm-manifest',
  'only support file type',
]);
export const DEFAULT_ERROR_PATTERN = DEFAULT_ERROR_TERMS.join('|');
export const ERROR_LEVEL_LITERAL = '[error]';
export const DEFAULT_OPEN_WAIT_MS = 8000;
export const DEFAULT_REFRESH_WAIT_MS = 60000;
export const DEFAULT_CLOSE_WAIT_MS = 2000;
export const DEFAULT_POLL_INTERVAL_MS = 1000;
export const POLL_BACKOFF_FACTOR = 2;
export const POLL_BACKOFF_MAX_FACTOR = 4;
export const MAX_READINESS_ATTEMPTS = 200;
export const DEFAULT_TIMEOUT_MS = 120000;
export const DEFAULT_SCREENSHOT_NAME = 'simulator.png';
export const DEFAULT_SUMMARY_NAME = 'summary.json';
export const EVIDENCE_TAG = '[证据层级: L3-模拟器]';
export const LAYER_TAG = '[L3-模拟器]';
export const EVIDENCE_LAYER = 'L3-模拟器';
export const SCOPE_NOTE = '仅微信开发者工具模拟器（L3）观察；模拟器数字不作性能门，不构成真机证据';
export const EXIT_OK = 0;
export const EXIT_FAIL_CLOSED = 1;
export const EXIT_USAGE_ERROR = 2;

export const REQUIRED_POSITIVE_FLAGS = Object.freeze([
  'hasAuditWxBuild',
  'hasAuditWxEngine',
  'hasProbeWasm',
  'hasWasmInstantiate',
  'hasProbeLoadFont',
  'hasBootPrewarm',
]);
export const CORE_POSITIVE_FLAGS = Object.freeze([
  'hasProbeWasm',
  'hasWasmInstantiate',
  'hasProbeLoadFont',
  'hasBootPrewarm',
]);

export const TOOL_DIR = path.dirname(fileURLToPath(import.meta.url));
export const AUDIT_ROOT = path.resolve(TOOL_DIR, '../..');
export const REPORTS_DIR = path.join(AUDIT_ROOT, 'reports');

const CONTROL_CHARS_RE = /[\r\n\0]/;
const CONSOLE_KEYS = Object.freeze(['all', 'audit', 'error', 'wasm', 'loadFont']);
const ENVELOPE_SUCCESS_TOOLS = new Set([
  'open_project_window',
  'simulator_refresh',
  'simulator_screenshot',
  'close_project_window',
]);
// 不需要引号的安全字面量（空格、引号、|、&、; 等一律加引号或拒绝）。
const SAFE_LITERAL_RE = /^[A-Za-z0-9_.\-\[\]=:+,/]+$/;

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function toText(value) {
  if (value === undefined || value === null) return '';
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return typeof value === 'string' ? value : String(value);
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function errorText(error) {
  if (!error) return null;
  if (error instanceof Error) {
    return error.code ? `${error.code}: ${error.message}` : error.message;
  }
  return String(error);
}

function defaultFileExists(candidate) {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function defaultIsDirectory(candidate) {
  try {
    return fs.statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function defaultFileSize(candidate) {
  try {
    const stat = fs.statSync(candidate);
    return stat.isFile() ? stat.size : -1;
  } catch {
    return -1;
  }
}

/** 大小写不敏感（Windows 路径守卫口径）判断 target 是否等于或位于 parent 内。 */
export function isPathInsideOrEqual(target, parent) {
  if (typeof target !== 'string' || typeof parent !== 'string' || !target || !parent) return false;
  const targetLc = path.resolve(target).toLowerCase();
  const parentLc = path.resolve(parent).toLowerCase();
  if (targetLc === parentLc) return true;
  const rel = path.relative(parentLc, targetLc);
  if (rel === '') return true;
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  return true;
}

/** 拒写 audit/reports：out 目录不得等于或位于 audit/reports 之下（含大小写变体）。 */
export function assertOutDirNotReports(outDir) {
  if (isPathInsideOrEqual(outDir, REPORTS_DIR)) {
    throw new Error(`refuse-reports-write: --out 不得位于 audit/reports 下（${outDir}）`);
  }
}

/** 拒写 project 目录：out 目录不得等于或位于 project 目录内（避免污染探针工程）。 */
export function assertOutDirNotInsideProject(outDir, projectDir) {
  if (isPathInsideOrEqual(outDir, projectDir)) {
    throw new Error(`refuse-out-inside-project: --out 不得等于或位于 --project 内（out=${outDir} project=${projectDir}）`);
  }
}

function assertBareFileName(name, label) {
  if (typeof name !== 'string' || name.length === 0) throw new Error(`${label} 不能为空`);
  if (CONTROL_CHARS_RE.test(name)) throw new Error(`${label} 不得包含控制字符`);
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\') || path.basename(name) !== name) {
    throw new Error(`${label} 只能是 out 目录内的裸文件名：${name}`);
  }
}

// ---------------------------------------------------------------------------
// 真实 wechatide grep 语义：字面量 substring + 独立 -n / -i
// ---------------------------------------------------------------------------

/** 校验字面量 pattern：禁止会导致真实 CLI 失效或歧义的形态（ERE 交替 |、组合 flag、控制字符）。 */
export function assertLiteralTerm(term, label = 'pattern') {
  if (typeof term !== 'string' || term.length === 0) throw new Error(`${label} 不能为空`);
  if (CONTROL_CHARS_RE.test(term)) throw new Error(`${label} 不得包含控制字符`);
  if (term.includes('|')) {
    throw new Error(`${label} 不得包含 |（真实 wechatide CLI 只支持字面量 substring，不支持 ERE 交替；请拆成多个独立 pattern）`);
  }
  if (term.startsWith('-')) throw new Error(`${label} 不得以 - 开头（会被当作 grep 选项）`);
  if (term.includes("'") && term.includes('"')) throw new Error(`${label} 不得同时包含单引号与双引号`);
  return term;
}

function quoteCommandLiteral(term) {
  if (SAFE_LITERAL_RE.test(term)) return term;
  if (!term.includes("'")) return `'${term}'`;
  if (!term.includes('"')) return `"${term}"`;
  throw new Error(`pattern 无法安全引用：${term}`);
}

/** 生成真实 CLI 可执行的 grep 命令：字面量 substring + 独立 -n 或 -i（绝不生成 -E/-iE/-in/|/多 -e）。 */
export function buildLiteralGrepCommand(term, { lineNumbers = false, ignoreCase = false } = {}) {
  const value = assertLiteralTerm(term, 'pattern');
  const flags = [];
  if (lineNumbers) flags.push('-n');
  if (ignoreCase) flags.push('-i');
  const flagText = flags.length > 0 ? ` ${flags.join(' ')}` : '';
  return `grep${flagText} ${quoteCommandLiteral(value)}`;
}

/** 把 --error-pattern / 默认词表解析为去重后的字面量词列表（用 | 分隔多个词，词之间拆成独立 grep 调用）。 */
export function parseErrorTerms(input) {
  const items = Array.isArray(input) ? input : [input];
  const terms = [];
  for (const item of items) {
    if (typeof item !== 'string') continue;
    for (const part of item.split('|')) {
      const term = part.trim();
      if (term.length > 0) terms.push(term);
    }
  }
  const deduped = [...new Set(terms)];
  return deduped.length > 0 ? deduped : [...DEFAULT_ERROR_TERMS];
}

/** 每个 filter 一条独立 `grep -n <literal>`（真实 CLI 不支持 ERE 交替，不能合并成 -nE a|b）。 */
export function buildConsoleAuditCommands(filters) {
  const list = Array.isArray(filters) && filters.length > 0 ? filters : DEFAULT_FILTERS;
  return list.map((filter) => buildLiteralGrepCommand(assertLiteralTerm(filter, 'filter'), { lineNumbers: true }));
}

/** 每个 error 词一条独立 `grep -i <literal>`（真实 CLI 不支持 -iE / 交替；-i 输出不带行号，由客户端合并）。 */
export function buildErrorCommands(errorPattern) {
  const terms = parseErrorTerms(errorPattern);
  return terms.map((term) => buildLiteralGrepCommand(assertLiteralTerm(term, 'error-pattern'), { ignoreCase: true }));
}

/** error level 字面量检测：独立 -n + 字面量 [error]。 */
export function buildErrorLevelCommand() {
  return buildLiteralGrepCommand(ERROR_LEVEL_LITERAL, { lineNumbers: true });
}

// ---------------------------------------------------------------------------
// CLI 参数与 wechatide CLI 路径解析
// ---------------------------------------------------------------------------

export function formatUsage() {
  return [
    '用法：node audit/tools/wx-evidence-prep/wx-l3-engine-probe.mjs --project <绝对路径工程目录> --out <输出目录> [选项]',
    '',
    '必填：',
    '  --project <dir>          已构建好的微信小游戏工程目录（必须为绝对路径）',
    '  --out <dir>              原始输出与 summary.json 的输出目录（拒绝落在 audit/reports 下；不得等于或位于 --project 内）',
    '',
    '选项：',
    '  --filter <literal>       控制台关键行过滤（字面量 substring，可重复；每个 filter 独立调用 grep -n <literal>；默认 audit-wx-build、audit-wx-engine）',
    '  --error-pattern <terms>  console-error 字面量词表（用 | 分隔多个词，脚本拆成多条 grep -i <literal> 调用；真实 CLI 不支持 ERE；默认 error|exception|TypeError|ReferenceError|Uncaught|RET_NOT_EXISTS|warm-manifest|only support file type）',
    '  --wechatide <path>       wechatide CLI 路径（优先级：本参数 > 环境变量 > 默认长路径）',
    '  --skill-version <ver>    check_wechatide_status --skill-version（默认 0.4.2）',
    '  --open-wait-ms <ms>      open_project_window 后就绪轮询总预算（默认 8000；0 跳过轮询）',
    '  --refresh-wait-ms <ms>   simulator_refresh 后就绪轮询总预算（默认 60000；0 跳过轮询）',
    '  --poll-interval-ms <ms>  就绪轮询基础间隔（默认 1000，有界指数退避，最多 4 倍）',
    '  --close-wait-ms <ms>     close_project_window 后固定等待毫秒数（默认 2000）',
    '  --screenshot-name <name> 截图文件名（默认 simulator.png，仅写 out 目录）',
    '  --summary-name <name>    summary 文件名（默认 summary.json）',
    '  --timeout-ms <ms>        单条 wechatide 命令超时（默认 120000）',
    '  --help, -h               显示本帮助',
    '',
    '环境变量：WECHATIDE_CLI（优先）、WECHATIDE_PATH；均低于 --wechatide，高于默认长路径。',
    `默认 wechatide 长路径：${DEFAULT_WECHATIDE_CLI}`,
    '固定参数：-c dsh（client 名固定；不提供覆盖开关）。',
    'console 命令只用字面量 substring + 独立 -n / -i（真实 CLI 不支持 -E / -iE / -in / | / 多 -e）。',
    '正向证据门（fail-closed，无跳过开关）：ok=true 要求 audit-wx-build、audit-wx-engine、probe wasm instantiate ok、probe loadFont family、boot prewarm ok 齐全；缺失记 no-positive-evidence / positive-evidence-incomplete。',
    '构建前提（M341，probe-only 已退役为生产默认）：--project 须由 tools/wx-build/build-wx.mjs 的默认真实构建（engine bundle + canonical core）产出；--probe-only 证据探针构建缺 audit-wx-engine/boot prewarm 正向行，无法通过正向证据门。本脚本不构建工程。',
    `证据层级：${EVIDENCE_TAG}（${LAYER_TAG}）；模拟器数字不作性能门，不声称真机结论。`,
    '退出码：0=采集完成、正向证据齐全、console error 为空且无负向探针信号；1=命令失败/结果异常/console error/负向探针信号/截图落盘失败/正向证据缺失（fail-closed）；2=参数或环境错误。',
  ].join('\n');
}

const VALUE_FLAGS = new Set([
  '--project',
  '--out',
  '--filter',
  '--error-pattern',
  '--wechatide',
  '--skill-version',
  '--open-wait-ms',
  '--refresh-wait-ms',
  '--poll-interval-ms',
  '--close-wait-ms',
  '--screenshot-name',
  '--summary-name',
  '--timeout-ms',
]);

function parseNonNegativeInt(raw, flag, { min = 0 } = {}) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new Error(`${flag} 需要非负整数，收到：${JSON.stringify(raw)}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${flag} 超出允许范围（>=${min}）：${raw}`);
  }
  return value;
}

export function parseProbeArgs(argv) {
  if (!Array.isArray(argv)) throw new TypeError('argv 必须是字符串数组');
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };

  const raw = {
    project: null,
    out: null,
    filters: [],
    errorPatterns: [],
    wechatide: null,
    skillVersion: DEFAULT_SKILL_VERSION,
    openWaitMs: DEFAULT_OPEN_WAIT_MS,
    refreshWaitMs: DEFAULT_REFRESH_WAIT_MS,
    closeWaitMs: DEFAULT_CLOSE_WAIT_MS,
    pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    screenshotName: DEFAULT_SCREENSHOT_NAME,
    summaryName: DEFAULT_SUMMARY_NAME,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') throw new TypeError(`CLI 参数必须是字符串：${String(arg)}`);
    if (arg === '--help' || arg === '-h') continue;
    if (!arg.startsWith('--')) throw new Error(`未知参数：${arg}`);
    const eqIndex = arg.indexOf('=');
    const flag = eqIndex > 0 ? arg.slice(0, eqIndex) : arg;
    if (!VALUE_FLAGS.has(flag)) throw new Error(`未知参数：${arg}`);
    let value;
    if (eqIndex > 0) {
      value = arg.slice(eqIndex + 1);
    } else {
      value = argv[i + 1];
      i += 1;
      if (value === undefined || (typeof value === 'string' && value.startsWith('--'))) {
        throw new Error(`参数缺少值：${flag}`);
      }
    }
    if (typeof value !== 'string') throw new TypeError(`参数值必须是字符串：${flag}`);
    if (value.length === 0) throw new Error(`参数值不能为空：${flag}`);

    if (flag === '--project') raw.project = value;
    else if (flag === '--out') raw.out = value;
    else if (flag === '--filter') {
      if (CONTROL_CHARS_RE.test(value)) throw new Error('--filter 不得包含控制字符');
      raw.filters.push(value);
    } else if (flag === '--error-pattern') {
      if (CONTROL_CHARS_RE.test(value)) throw new Error('--error-pattern 不得包含控制字符');
      raw.errorPatterns.push(value);
    } else if (flag === '--wechatide') {
      if (CONTROL_CHARS_RE.test(value)) throw new Error('--wechatide 不得包含控制字符');
      raw.wechatide = value;
    } else if (flag === '--skill-version') {
      if (CONTROL_CHARS_RE.test(value)) throw new Error('--skill-version 不得包含控制字符');
      raw.skillVersion = value;
    } else if (flag === '--open-wait-ms') raw.openWaitMs = parseNonNegativeInt(value, flag);
    else if (flag === '--refresh-wait-ms') raw.refreshWaitMs = parseNonNegativeInt(value, flag);
    else if (flag === '--poll-interval-ms') raw.pollIntervalMs = parseNonNegativeInt(value, flag, { min: 1 });
    else if (flag === '--close-wait-ms') raw.closeWaitMs = parseNonNegativeInt(value, flag);
    else if (flag === '--timeout-ms') raw.timeoutMs = parseNonNegativeInt(value, flag, { min: 1 });
    else if (flag === '--screenshot-name') {
      assertBareFileName(value, '--screenshot-name');
      raw.screenshotName = value;
    } else if (flag === '--summary-name') {
      assertBareFileName(value, '--summary-name');
      raw.summaryName = value;
    }
  }

  if (!raw.project) throw new Error('缺少必填参数 --project <绝对路径工程目录>');
  if (!path.isAbsolute(raw.project)) throw new Error(`--project 必须是绝对路径：${raw.project}`);
  if (!raw.out) throw new Error('缺少必填参数 --out <输出目录>');
  if (CONTROL_CHARS_RE.test(raw.out)) throw new Error('--out 含非法字符');
  const outDir = path.resolve(raw.out);
  const projectDir = path.resolve(raw.project);
  assertOutDirNotReports(outDir);
  assertOutDirNotInsideProject(outDir, projectDir);
  const filters = raw.filters.length > 0 ? raw.filters : [...DEFAULT_FILTERS];
  for (const filter of filters) assertLiteralTerm(filter, '--filter');
  const errorTerms = parseErrorTerms(raw.errorPatterns.length > 0 ? raw.errorPatterns : [DEFAULT_ERROR_PATTERN]);
  for (const term of errorTerms) assertLiteralTerm(term, '--error-pattern');
  const errorPattern = errorTerms.join('|');

  return {
    help: false,
    projectDir,
    outDir,
    filters,
    errorPattern,
    errorTerms,
    wechatideCli: raw.wechatide,
    skillVersion: raw.skillVersion,
    openWaitMs: raw.openWaitMs,
    refreshWaitMs: raw.refreshWaitMs,
    closeWaitMs: raw.closeWaitMs,
    pollIntervalMs: raw.pollIntervalMs,
    screenshotName: raw.screenshotName,
    summaryName: raw.summaryName,
    timeoutMs: raw.timeoutMs,
  };
}

/** wechatide CLI 路径解析：显式参数 > 环境变量 WECHATIDE_CLI > WECHATIDE_PATH > 默认长路径。 */
export function resolveWechatideCli({ explicit = null, env = process.env, fileExists = defaultFileExists, defaultPath = DEFAULT_WECHATIDE_CLI } = {}) {
  let candidate = null;
  let source = null;
  const explicitText = typeof explicit === 'string' ? explicit.trim() : '';
  if (explicitText) {
    candidate = explicitText;
    source = 'explicit';
  } else if (env && typeof env.WECHATIDE_CLI === 'string' && env.WECHATIDE_CLI.trim()) {
    candidate = env.WECHATIDE_CLI.trim();
    source = 'env:WECHATIDE_CLI';
  } else if (env && typeof env.WECHATIDE_PATH === 'string' && env.WECHATIDE_PATH.trim()) {
    candidate = env.WECHATIDE_PATH.trim();
    source = 'env:WECHATIDE_PATH';
  } else {
    candidate = defaultPath;
    source = 'default';
  }
  return {
    cliPath: candidate,
    source,
    found: Boolean(fileExists(candidate)),
  };
}

// ---------------------------------------------------------------------------
// wechatide 输出解析
// ---------------------------------------------------------------------------

/** 解析 wechatide CLI stdout：容忍 BOM 与 `[wechatide] skill-call:` 前缀；坏 JSON 不抛错。 */
export function parseWechatideJson(raw) {
  const text = stripBom(toText(raw)).trim();
  if (!text) return { parseOk: false, value: null, error: 'empty-output', prefix: null };
  const first = text.indexOf('{');
  if (first < 0) return { parseOk: false, value: null, error: 'no-json-object', prefix: null };
  const last = text.lastIndexOf('}');
  if (last < first) return { parseOk: false, value: null, error: 'unterminated-json-object', prefix: text.slice(0, first).trim() || null };
  const prefix = text.slice(0, first).trim() || null;
  const slice = text.slice(first, last + 1);
  try {
    return { parseOk: true, value: JSON.parse(slice), error: null, prefix };
  } catch (error) {
    return { parseOk: false, value: null, error: error instanceof Error ? error.message : String(error), prefix };
  }
}

/** 解析 get_simulator_console 的 result 字符串（M404 行格式：`<lineNo>:["[level]","message"]`；`grep -i` 输出无行号前缀）。 */
export function parseConsoleLines(raw) {
  const text = stripBom(toText(raw)).replace(/\r\n?/g, '\n');
  if (!text.trim()) return [];
  const lines = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\s+$/, '');
    const trimmed = line.trim();
    if (!trimmed || trimmed === '--' || /^[.…]+$/.test(trimmed)) continue;
    let lineNo = null;
    let body = line;
    const numbered = /^(\d+):(.*)$/.exec(line);
    if (numbered) {
      lineNo = Number(numbered[1]);
      body = numbered[2];
    }
    let level = null;
    let message = body;
    let jsonParsed = false;
    try {
      const value = JSON.parse(body);
      if (Array.isArray(value) && value.length >= 2 && typeof value[0] === 'string') {
        const rawLevel = value[0].trim();
        level = rawLevel.replace(/^\[|\]$/g, '') || null;
        message = typeof value[1] === 'string' ? value[1] : String(value[1]);
        jsonParsed = true;
      } else if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.message === 'string') {
        level = typeof value.level === 'string' ? value.level.replace(/^\[|\]$/g, '') || null : null;
        message = value.message;
        jsonParsed = true;
      }
    } catch {
      // 非 JSON 行（例如 grep -i 截出的普通文本）原样保留为 message。
    }
    lines.push({ line: lineNo, level, message, raw: line, jsonParsed });
  }
  return lines;
}

const CONSOLE_LEVEL_TAG_RE = /^\[[^\[\]]+\]$/;

function consoleLineFromLevelPair(levelText, messageText) {
  const rawLevel = String(levelText).trim();
  const level = rawLevel.replace(/^\[|\]$/g, '') || null;
  const message = String(messageText);
  return {
    line: null,
    level,
    message,
    raw: JSON.stringify([rawLevel, message]),
    jsonParsed: true,
  };
}

function parseConsoleArrayResult(items) {
  const lines = [];
  let index = 0;
  while (index < items.length) {
    const item = items[index];
    if (CONSOLE_LEVEL_TAG_RE.test(item.trim()) && index + 1 < items.length) {
      lines.push(consoleLineFromLevelPair(item, items[index + 1]));
      index += 2;
      continue;
    }
    lines.push(...parseConsoleLines(item));
    index += 1;
  }
  return lines;
}

/**
 * 解析 get_simulator_console 的 result：
 * - 字符串（grep -n 等）：`N:["[level]","message"]` 逐行解析；
 * - 字符串数组（真实 wechatide 0.4.2 grep -i 命中形态）：`["[level]","message"]` 成对归一化为
 *   无行号行；多命中扁平数组 `["[level]","msg",...]` 同样逐对解析；不成对字符串按普通 console 行解析。
 * - 其他形态返回 []（由 validateStepResult fail-closed）。
 */
export function parseConsoleResult(result) {
  if (typeof result === 'string') return parseConsoleLines(result);
  if (Array.isArray(result) && result.every((item) => typeof item === 'string')) {
    return parseConsoleArrayResult(result);
  }
  return [];
}

function isConsoleResultShape(result) {
  return typeof result === 'string'
    || (Array.isArray(result) && result.every((item) => typeof item === 'string'));
}

/**
 * 合并多个 console call / 多条命令行结果：
 * - 同一 (line, message) 去重；
 * - 同一 message 同时出现带行号（grep -n）和不带行号（grep -i）版本时保留带行号条目并原位替换，
 *   避免 grep -i 丢行号造成的重复/行号丢失。
 */
export function mergeLineLists(...lists) {
  const out = [];
  const numberedKeys = new Set();
  const byMessage = new Map();
  for (const list of lists) {
    for (const line of list || []) {
      if (!line || typeof line.message !== 'string') continue;
      const hasNumber = typeof line.line === 'number' && Number.isFinite(line.line);
      const existing = byMessage.get(line.message);
      if (!hasNumber) {
        if (existing) continue;
        byMessage.set(line.message, { index: out.length, numbered: false });
        out.push(line);
        continue;
      }
      const key = `${line.line}\u0000${line.message}`;
      if (numberedKeys.has(key)) continue;
      numberedKeys.add(key);
      if (existing && !existing.numbered) {
        out[existing.index] = line;
        byMessage.set(line.message, { index: existing.index, numbered: true });
        continue;
      }
      if (!existing) byMessage.set(line.message, { index: out.length, numbered: true });
      out.push(line);
    }
  }
  return out;
}

function sortByConsoleLine(list) {
  return [...list].sort((a, b) => {
    const aLine = typeof a.line === 'number' ? a.line : Number.POSITIVE_INFINITY;
    const bLine = typeof b.line === 'number' ? b.line : Number.POSITIVE_INFINITY;
    return aLine - bLine;
  });
}

function matchesLiteral(haystack, needle, ignoreCase = false) {
  if (typeof haystack !== 'string') return false;
  if (ignoreCase) return haystack.toLowerCase().includes(String(needle).toLowerCase());
  return haystack.includes(String(needle));
}

function filterConsoleLines(spec, parsedLines) {
  if (!spec || !spec.kind || spec.kind === 'all' || spec.kind === 'wasm' || spec.kind === 'loadFont') return parsedLines;
  if (spec.kind === 'audit') {
    return parsedLines.filter((line) => matchesLiteral(line.message, spec.match) || matchesLiteral(line.raw, spec.match));
  }
  if (spec.kind === 'error-term') {
    return parsedLines.filter((line) => matchesLiteral(line.message, spec.match, true) || matchesLiteral(line.raw, spec.match, true));
  }
  if (spec.kind === 'error-level') {
    return parsedLines.filter((line) => (
      line.level === 'error'
      || /\[error\]/i.test(line.raw || '')
      || matchesLiteral(line.message, spec.match, true)
    ));
  }
  return parsedLines;
}

/** 正向证据门控：计算必需/核心正向 flag 的满足情况（默认 fail-closed，无跳过开关）。 */
export function evaluatePositiveEvidence(flags = {}, required = REQUIRED_POSITIVE_FLAGS) {
  const requiredList = Array.isArray(required) && required.length > 0 ? required : REQUIRED_POSITIVE_FLAGS;
  const present = REQUIRED_POSITIVE_FLAGS.filter((name) => flags && flags[name] === true);
  const missing = requiredList.filter((name) => !flags || flags[name] !== true);
  const hasAny = CORE_POSITIVE_FLAGS.some((name) => flags && flags[name] === true);
  return {
    required: [...requiredList],
    present,
    missing,
    hasAny,
    ok: missing.length === 0,
  };
}

/** 由解析后的 console 行推导关键行、覆盖 flag 与探针证据；正向 flag 只认正向证据，skipped/负向行不算成功信号。 */
export function deriveProbeSignals(lines, errorLines = []) {
  const list = (Array.isArray(lines) ? lines : []).filter((entry) => entry && typeof entry.message === 'string');
  const messages = list.map((entry) => entry.message);
  const auditWxBuild = sortByConsoleLine(list.filter((entry) => /\[audit-wx-build\]/.test(entry.message)));
  const auditWxEngine = sortByConsoleLine(list.filter((entry) => /\[audit-wx-engine\]/.test(entry.message)));
  const wasmInstantiations = [];
  const loadFontFamilies = [];
  const mountLines = [];
  let bootPrewarmMs = null;
  const negativeWordRe = /\b(?:fail|failed|failure|error|unavailable|skipped)\b/i;

  for (const entry of list) {
    const message = entry.message;
    const instantiate = /probe wasm instantiate ok:\s*([^\s]+)\s+exports=(.+)$/i.exec(message);
    if (instantiate) {
      const exportNames = instantiate[2]
        .split(',')
        .map((name) => name.trim())
        .filter(Boolean);
      wasmInstantiations.push({
        file: instantiate[1],
        exportCount: exportNames.length,
        exports: exportNames,
      });
    }
    const font = /probe loadFont family=(.*)$/i.exec(message);
    if (font) {
      const family = font[1].trim();
      if (family && !/^null$/i.test(family)) loadFontFamilies.push(family);
    }
    if (bootPrewarmMs === null && !negativeWordRe.test(message)) {
      const prewarm = /bootPrewarmMs\s*=\s*([0-9]+(?:\.[0-9]+)?)/i.exec(message);
      if (prewarm) bootPrewarmMs = Number(prewarm[1]);
    }
    if (/\[audit-wx-engine\]/.test(message) && /\bmount\s+game=\S+/i.test(message) && !/\bmount failed\b/i.test(message)) {
      mountLines.push(entry);
    }
  }

  const hasWasmInstantiate = wasmInstantiations.length > 0 || messages.some((message) => /probe wasm instantiate ok\b/i.test(message));
  const hasProbeWasm = messages.some((message) => /probe wasm instantiate ok:\s*\S+\s+exports=/i.test(message));
  const hasWasmSkipped = messages.some((message) => /probe wasm skipped\b/i.test(message));
  const hasWasmInvalid = messages.some((message) => /probe wasm invalid\b/i.test(message));
  const hasWasmUnavailable = messages.some((message) => /probe wasm unavailable\b/i.test(message));
  const hasWasmError = messages.some((message) => /probe wasm error\b/i.test(message));
  const hasWasmInstantiateFailed = messages.some((message) => /probe wasm instantiate failed\b/i.test(message));
  const hasProbeLoadFont = loadFontFamilies.length > 0;
  const hasLoadFontSkipped = messages.some((message) => /probe loadFont skipped\b/i.test(message));
  const hasLoadFontInvalid = messages.some((message) => /probe loadFont invalid\b/i.test(message));
  const hasLoadFontUnavailable = messages.some((message) => /probe loadFont unavailable\b/i.test(message));
  const hasLoadFontError = messages.some((message) => /probe loadFont error\b/i.test(message));
  const hasLoadFontNull = messages.some((message) => /probe loadFont family=null\b/i.test(message));
  const hasBootPrewarm = messages.some((message) => (
    /boot prewarm ok\b/i.test(message)
    || (/bootPrewarmMs\s*=\s*[0-9]/i.test(message) && !negativeWordRe.test(message))
  ));
  const hasMountLine = mountLines.length > 0;
  const hasMountFailed = messages.some((message) => /\[audit-wx-engine\]\s*mount failed\b/i.test(message));
  const negativeSignals = [
    ['hasWasmUnavailable', hasWasmUnavailable],
    ['hasWasmInstantiateFailed', hasWasmInstantiateFailed],
    ['hasWasmError', hasWasmError],
    ['hasWasmInvalid', hasWasmInvalid],
    ['hasLoadFontUnavailable', hasLoadFontUnavailable],
    ['hasLoadFontError', hasLoadFontError],
    ['hasLoadFontNull', hasLoadFontNull],
    ['hasLoadFontInvalid', hasLoadFontInvalid],
    ['hasMountFailed', hasMountFailed],
  ].filter(([, value]) => value).map(([name]) => name);

  const flags = {
    hasAuditWxBuild: auditWxBuild.length > 0,
    hasAuditWxEngine: auditWxEngine.length > 0,
    hasProbeWasm,
    hasWasmInstantiate,
    hasProbeLoadFont,
    hasLoadFontSkipped,
    hasWasmSkipped,
    hasWasmInvalid,
    hasLoadFontInvalid,
    hasWasmUnavailable,
    hasWasmInstantiateFailed,
    hasWasmError,
    hasLoadFontUnavailable,
    hasLoadFontError,
    hasLoadFontNull,
    hasBootPrewarm,
    hasMountLine,
    hasMountFailed,
    hasNegativeProbeSignal: negativeSignals.length > 0,
    hasConsoleError: (Array.isArray(errorLines) ? errorLines : []).length > 0,
  };
  const positiveEvidence = evaluatePositiveEvidence(flags);
  flags.hasPositiveEvidence = positiveEvidence.hasAny;
  flags.hasRequiredPositiveEvidence = positiveEvidence.ok;

  return {
    keyLines: { auditWxBuild, auditWxEngine },
    flags,
    positiveEvidence,
    probeEvidence: {
      wasmInstantiations,
      loadFontFamilies,
      bootPrewarmMs,
      mountLines,
      negativeSignals,
    },
  };
}

// ---------------------------------------------------------------------------
// 步骤定义、runner、结果校验
// ---------------------------------------------------------------------------

/** 固定顺序的 wechatide 工具序列（对齐 M404 l3-m404.ps1 与 M423 T5；M448 拆分字面量命令并加入就绪轮询）。 */
export function buildProbeSteps({
  projectDir,
  outDir,
  filters = DEFAULT_FILTERS,
  errorPattern = DEFAULT_ERROR_PATTERN,
  skillVersion = DEFAULT_SKILL_VERSION,
  openWaitMs = DEFAULT_OPEN_WAIT_MS,
  refreshWaitMs = DEFAULT_REFRESH_WAIT_MS,
  closeWaitMs = DEFAULT_CLOSE_WAIT_MS,
  screenshotName = DEFAULT_SCREENSHOT_NAME,
} = {}) {
  const client = ['-c', WECHATIDE_CLIENT];
  const project = ['--project', projectDir];
  const screenshotPath = path.join(outDir, screenshotName);
  const auditCommands = buildConsoleAuditCommands(filters);
  const errorTerms = parseErrorTerms(errorPattern);
  const errorCommands = buildErrorCommands(errorTerms);
  const errorLevelCommand = buildErrorLevelCommand();

  return [
    { id: '01-status', tool: 'check_wechatide_status', consoleKey: null, args: [...client, 'check_wechatide_status', '--skill-version', skillVersion], waitAfterMs: 0 },
    { id: '02-projects-before', tool: 'project_list', consoleKey: null, args: [...client, 'project_list', '--scope', 'all'], waitAfterMs: 0 },
    {
      id: '03-open',
      tool: 'open_project_window',
      consoleKey: null,
      args: [...client, 'open_project_window', ...project, '--window-mode', 'liteMode'],
      readinessPhase: 'open',
      readinessBudgetMs: openWaitMs,
      waitAfterMs: 0,
    },
    {
      id: '04-refresh',
      tool: 'simulator_refresh',
      consoleKey: null,
      args: [...client, 'simulator_refresh', ...project],
      readinessPhase: 'refresh',
      readinessBudgetMs: refreshWaitMs,
      waitAfterMs: 0,
    },
    {
      id: '05-console-all',
      tool: 'get_simulator_console',
      consoleKey: 'all',
      consoleSpecs: [{ command: 'grep -n .', kind: 'all', match: null }],
      waitAfterMs: 0,
    },
    {
      id: '06-console-audit',
      tool: 'get_simulator_console',
      consoleKey: 'audit',
      consoleSpecs: filters.map((filter, index) => ({
        command: auditCommands[index],
        kind: 'audit',
        match: filter,
      })),
      waitAfterMs: 0,
    },
    {
      id: '07-console-error',
      tool: 'get_simulator_console',
      consoleKey: 'error',
      consoleSpecs: [
        ...errorTerms.map((term, index) => ({
          command: errorCommands[index],
          kind: 'error-term',
          match: term,
        })),
        { command: errorLevelCommand, kind: 'error-level', match: ERROR_LEVEL_LITERAL },
      ],
      waitAfterMs: 0,
    },
    {
      id: '08-console-wasm',
      tool: 'get_simulator_console',
      consoleKey: 'wasm',
      consoleSpecs: [{ command: 'grep -n wasm', kind: 'wasm', match: null }],
      waitAfterMs: 0,
    },
    {
      id: '09-console-loadfont',
      tool: 'get_simulator_console',
      consoleKey: 'loadFont',
      consoleSpecs: [{ command: 'grep -n loadFont', kind: 'loadFont', match: null }],
      waitAfterMs: 0,
    },
    { id: '10-screenshot', tool: 'simulator_screenshot', consoleKey: null, args: [...client, 'simulator_screenshot', ...project, '--path', screenshotPath, '--wait', '2', '--optimize', 'false'], waitAfterMs: 0 },
    { id: '11-close', tool: 'close_project_window', consoleKey: null, args: [...client, 'close_project_window', ...project], waitAfterMs: closeWaitMs },
    { id: '12-projects-after', tool: 'project_list', consoleKey: null, args: [...client, 'project_list', '--scope', 'all'], waitAfterMs: 0 },
    { id: '13-status-after', tool: 'check_wechatide_status', consoleKey: null, args: [...client, 'check_wechatide_status', '--skill-version', skillVersion], waitAfterMs: 0 },
  ];
}

export function quoteForCmd(arg) {
  const value = String(arg);
  if (value.length > 0 && !/[\s"&|<>^()%!]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

export function buildWindowsCommandLine(file, args) {
  return [file, ...args].map(quoteForCmd).join(' ');
}

function normalizeSpawnResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return { exitCode: null, stdout: '', stderr: '', error: 'spawnSync returned no result', signal: null };
  }
  return {
    exitCode: typeof raw.status === 'number' ? raw.status : null,
    stdout: toText(raw.stdout),
    stderr: toText(raw.stderr),
    error: errorText(raw.error),
    signal: raw.signal ?? null,
  };
}

function normalizeRunnerResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return { exitCode: null, stdout: '', stderr: '', error: 'runner returned no result', signal: null };
  }
  const exitCode = typeof raw.exitCode === 'number'
    ? raw.exitCode
    : (typeof raw.status === 'number' ? raw.status : null);
  return {
    exitCode,
    stdout: toText(raw.stdout),
    stderr: toText(raw.stderr),
    error: errorText(raw.error),
    signal: raw.signal ?? null,
  };
}

/** 默认 runner：Windows 上 .cmd/.bat 经 ComSpec /d /s /c 调用（兼容中文长路径与空格），其余直调。 */
export function createDefaultRunner({
  spawnSyncImpl = spawnSync,
  platform = process.platform,
  comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe',
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBuffer = 32 * 1024 * 1024,
} = {}) {
  return function defaultRunner({ file, args, timeoutMs: stepTimeoutMs }) {
    const effectiveTimeout = Number.isFinite(stepTimeoutMs) ? stepTimeoutMs : timeoutMs;
    try {
      if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(file)) {
        const line = `"${buildWindowsCommandLine(file, args)}"`;
        const raw = spawnSyncImpl(comspec, ['/d', '/s', '/c', line], {
          encoding: 'utf8',
          windowsHide: true,
          windowsVerbatimArguments: true,
          timeout: effectiveTimeout,
          maxBuffer,
        });
        return normalizeSpawnResult(raw);
      }
      const raw = spawnSyncImpl(file, args, {
        encoding: 'utf8',
        windowsHide: true,
        timeout: effectiveTimeout,
        maxBuffer,
      });
      return normalizeSpawnResult(raw);
    } catch (error) {
      return { exitCode: null, stdout: '', stderr: '', error: errorText(error), signal: null };
    }
  };
}

/** 单步结果校验；返回 null 表示通过，否则返回失败原因字符串（fail-closed）。 */
export function validateStepResult(step, runResult, parsed) {
  if (runResult.error) return `runner-error: ${runResult.error}`;
  if (runResult.exitCode !== 0) return `exit-code-${runResult.exitCode === null ? 'null' : runResult.exitCode}`;
  if (!parsed || !parsed.parseOk) {
    return `json-parse-failed${parsed && parsed.error ? `: ${parsed.error}` : ''}`;
  }
  const envelope = parsed.value;
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return 'envelope-not-object';
  if (envelope.ok === false) return 'envelope-ok-false';
  const result = envelope.result;

  if (step.tool === 'get_simulator_console') {
    if (typeof result === 'string') return null;
    if (Array.isArray(result)) {
      return result.every((item) => typeof item === 'string') ? null : 'console-result-array-non-string';
    }
    return 'console-result-not-string';
  }
  if (step.tool === 'check_wechatide_status') {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return 'status-result-not-object';
    if (result.loginExpired === true) return 'wechatide-login-expired';
    if (result.loginExpired !== false) return 'status-login-state-unknown';
    if (result.success === false) return 'wechatide-result-unsuccessful';
    if (typeof result.versionRelation !== 'string' || result.versionRelation.length === 0) {
      return 'wechatide-version-relation-missing';
    }
    if (result.versionRelation !== 'equal') {
      return `wechatide-version-relation-not-equal: ${result.versionRelation}`;
    }
    return null;
  }
  if (step.tool === 'project_list') {
    if (result && typeof result === 'object' && !Array.isArray(result) && result.success === false) {
      return 'wechatide-result-unsuccessful';
    }
    return null;
  }
  if (ENVELOPE_SUCCESS_TOOLS.has(step.tool)) {
    if (!result || typeof result !== 'object' || Array.isArray(result) || result.success !== true) {
      return 'wechatide-result-not-successful';
    }
    return null;
  }
  return null;
}

function extractStatusEnvelope(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { loginExpired: null, success: null, skillVersion: null, versionRelation: null };
  }
  return {
    loginExpired: typeof result.loginExpired === 'boolean' ? result.loginExpired : null,
    success: typeof result.success === 'boolean' ? result.success : null,
    skillVersion: typeof result.skillVersion === 'string' ? result.skillVersion : null,
    versionRelation: typeof result.versionRelation === 'string' ? result.versionRelation : null,
  };
}

function extractProjectCount(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  if (typeof result.count === 'number' && Number.isFinite(result.count)) return result.count;
  if (Array.isArray(result.projects)) return result.projects.length;
  return null;
}

function extractSuccessObject(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return null;
  return result;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function writeTextFile(filePath, text) {
  fs.writeFileSync(filePath, text, 'utf8');
}

function backoffDelayMs(pollIntervalMs, attempt) {
  const exponent = Math.min(Math.max(attempt - 1, 0), 8);
  const raw = pollIntervalMs * (POLL_BACKOFF_FACTOR ** exponent);
  return Math.min(raw, pollIntervalMs * POLL_BACKOFF_MAX_FACTOR);
}

/**
 * 执行一轮 L3 模拟器引擎探针采集。
 * 接受 parseProbeArgs 的输出字段，另支持注入：
 *   runner({ id, tool, file, args, command, commandIndex, timeoutMs }) => { exitCode, stdout, stderr, error }
 *   sleep(ms)、nowMs()、fileExists(p)、fileSize(p)、isDirectory(p)、now()、env、timeoutMs、waits 等。
 * 返回 { ok, exitCode, status, summary, summaryPath }。
 */
export async function runWxL3EngineProbe(options = {}) {
  const {
    runner = createDefaultRunner({ timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS }),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    nowMs = () => Date.now(),
    fileExists = defaultFileExists,
    fileSize = defaultFileSize,
    isDirectory = defaultIsDirectory,
    now = () => new Date().toISOString(),
    env = process.env,
  } = options;

  if (typeof options.projectDir !== 'string' || !path.isAbsolute(options.projectDir)) {
    throw new Error('projectDir 必须是绝对路径');
  }
  if (typeof options.outDir !== 'string' || !options.outDir) throw new Error('outDir 不能为空');
  const projectDir = path.resolve(options.projectDir);
  const outDir = path.resolve(options.outDir);
  assertOutDirNotReports(outDir);
  assertOutDirNotInsideProject(outDir, projectDir);

  const filters = Array.isArray(options.filters) && options.filters.length > 0 ? options.filters.slice() : [...DEFAULT_FILTERS];
  for (const filter of filters) {
    if (typeof filter !== 'string' || filter.length === 0 || CONTROL_CHARS_RE.test(filter)) {
      throw new Error(`filters 含非法 pattern：${JSON.stringify(filter)}`);
    }
    assertLiteralTerm(filter, 'filters');
  }
  const errorSource = Array.isArray(options.errorTerms) && options.errorTerms.length > 0
    ? options.errorTerms
    : (typeof options.errorPattern === 'string' && options.errorPattern.length > 0 ? options.errorPattern : DEFAULT_ERROR_PATTERN);
  const errorTerms = parseErrorTerms(errorSource);
  for (const term of errorTerms) assertLiteralTerm(term, 'errorPattern');
  const errorPattern = errorTerms.join('|');
  const skillVersion = typeof options.skillVersion === 'string' && options.skillVersion.length > 0 ? options.skillVersion : DEFAULT_SKILL_VERSION;
  const screenshotName = options.screenshotName ?? DEFAULT_SCREENSHOT_NAME;
  const summaryName = options.summaryName ?? DEFAULT_SUMMARY_NAME;
  assertBareFileName(screenshotName, 'screenshotName');
  assertBareFileName(summaryName, 'summaryName');
  const openWaitMs = Number.isFinite(options.openWaitMs) && options.openWaitMs >= 0 ? Math.floor(options.openWaitMs) : DEFAULT_OPEN_WAIT_MS;
  const refreshWaitMs = Number.isFinite(options.refreshWaitMs) && options.refreshWaitMs >= 0 ? Math.floor(options.refreshWaitMs) : DEFAULT_REFRESH_WAIT_MS;
  const closeWaitMs = Number.isFinite(options.closeWaitMs) && options.closeWaitMs >= 0 ? Math.floor(options.closeWaitMs) : DEFAULT_CLOSE_WAIT_MS;
  const pollIntervalMs = Number.isInteger(options.pollIntervalMs) && options.pollIntervalMs > 0 ? options.pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const generatedAt = now();
  const screenshotPath = path.join(outDir, screenshotName);
  const summaryPath = path.join(outDir, summaryName);

  const cli = resolveWechatideCli({
    explicit: options.wechatideCli ?? null,
    env,
    fileExists,
  });
  const projectValid = isDirectory(projectDir);
  const failures = [];
  const steps = [];
  const aborted = { reason: null };
  const appliedWaits = [];
  const consoleLines = { all: [], audit: [], error: [], wasm: [], loadFont: [] };
  const consoleRawCounts = { all: 0, audit: 0, error: 0, wasm: 0, loadFont: 0 };
  const consoleCommandRecords = { all: [], audit: [], error: [], wasm: [], loadFont: [] };
  const consoleCommands = {
    all: 'grep -n .',
    audit: buildConsoleAuditCommands(filters),
    error: [...buildErrorCommands(errorTerms), buildErrorLevelCommand()],
    wasm: 'grep -n wasm',
    loadFont: 'grep -n loadFont',
  };
  const readiness = { open: null, refresh: null };
  const lifecycle = {
    loginExpiredBefore: null,
    loginExpiredAfter: null,
    loginSuccessBefore: null,
    loginSuccessAfter: null,
    skillVersionReported: null,
    versionRelation: null,
    skillVersionAfter: null,
    versionRelationAfter: null,
    winId: null,
    openType: null,
    refreshSuccess: null,
    closeSuccess: null,
    projectsBeforeCount: null,
    projectsAfterCount: null,
  };
  const screenshot = {
    requestedPath: screenshotPath,
    success: null,
    path: null,
    imageWidth: null,
    imageHeight: null,
    pathInsideOutDir: null,
    fileExists: null,
    fileBytes: null,
  };

  const buildSummary = (preflightOk) => {
    const unionLines = mergeLineLists(
      consoleLines.all,
      consoleLines.audit,
      consoleLines.error,
      consoleLines.wasm,
      consoleLines.loadFont,
    );
    const levelErrorLines = unionLines.filter((line) => line.level === 'error' || /^\[error\]/i.test(line.raw || ''));
    const errorLines = mergeLineLists(consoleLines.error, levelErrorLines);
    const signals = deriveProbeSignals(unionLines, errorLines);
    const negativeSignals = signals.probeEvidence.negativeSignals;
    const positiveEvidence = signals.positiveEvidence;
    const wechatLibLine = unionLines.find((line) => /^Wechat Lib:/i.test(line.message));
    const wechatLib = wechatLibLine ? wechatLibLine.message.replace(/^Wechat Lib:\s*/i, '').trim() : null;
    const finalFailures = failures.slice();
    if (errorLines.length > 0 && !finalFailures.some((item) => item.startsWith('console-error-lines:'))) {
      finalFailures.push(`console-error-lines: ${errorLines.length}`);
    }
    if (negativeSignals.length > 0 && !finalFailures.some((item) => item.startsWith('probe-negative-signals:'))) {
      finalFailures.push(`probe-negative-signals: ${negativeSignals.join(', ')}`);
    }
    if (!positiveEvidence.ok && preflightOk && aborted.reason === null && steps.length > 0) {
      if (!positiveEvidence.hasAny) {
        if (!finalFailures.includes('no-positive-evidence')) finalFailures.push('no-positive-evidence');
      } else {
        const reason = `positive-evidence-incomplete: missing ${positiveEvidence.missing.join(', ')}`;
        if (!finalFailures.some((item) => item.startsWith('positive-evidence-incomplete:'))) finalFailures.push(reason);
      }
    }
    const executionOk = preflightOk && aborted.reason === null && steps.length > 0 && steps.every((step) => step.ok) && finalFailures.length === 0;
    const ok = executionOk && errorLines.length === 0;
    const exitCode = ok ? EXIT_OK : (preflightOk ? EXIT_FAIL_CLOSED : EXIT_USAGE_ERROR);
    const summary = {
      schema: SUMMARY_SCHEMA,
      tool: TOOL_NAME,
      generatedAt,
      ok,
      status: ok ? 'ok' : 'fail-closed',
      exitCode,
      evidenceTag: EVIDENCE_TAG,
      layerTag: LAYER_TAG,
      evidenceLayer: EVIDENCE_LAYER,
      realDeviceVerified: false,
      scopeNote: SCOPE_NOTE,
      projectDir,
      outDir,
      environment: {
        wechatLib,
      },
      limitations: [
        '仅微信开发者工具模拟器（L3）观察；模拟器 ≠ 真机 JSVM/GL 驱动，模拟器毫秒数不作性能门',
        '不构成真机证据；真机矩阵与性能门仍待真机取证',
      ],
      wechatideClient: WECHATIDE_CLIENT,
      skillVersion,
      filters,
      errorPattern,
      errorTerms,
      cli: {
        path: cli.cliPath,
        source: cli.source,
        found: cli.found,
      },
      waits: {
        openMs: openWaitMs,
        refreshMs: refreshWaitMs,
        closeMs: closeWaitMs,
        pollIntervalMs,
        applied: appliedWaits,
      },
      readiness: { open: readiness.open, refresh: readiness.refresh },
      aborted: aborted.reason,
      steps,
      console: {
        all: { command: consoleCommands.all, rawLineCount: consoleRawCounts.all, lineCount: consoleLines.all.length, lines: consoleLines.all },
        audit: {
          commands: consoleCommands.audit,
          perCommand: consoleCommandRecords.audit,
          rawLineCount: consoleRawCounts.audit,
          lineCount: consoleLines.audit.length,
          lines: consoleLines.audit,
        },
        error: {
          commands: consoleCommands.error,
          perCommand: consoleCommandRecords.error,
          rawLineCount: consoleRawCounts.error,
          lineCount: consoleLines.error.length,
          lines: consoleLines.error,
        },
        wasm: { command: consoleCommands.wasm, rawLineCount: consoleRawCounts.wasm, lineCount: consoleLines.wasm.length, lines: consoleLines.wasm },
        loadFont: { command: consoleCommands.loadFont, rawLineCount: consoleRawCounts.loadFont, lineCount: consoleLines.loadFont.length, lines: consoleLines.loadFont },
      },
      keyLines: signals.keyLines,
      errorLines,
      flags: signals.flags,
      positiveEvidence: {
        ...positiveEvidence,
        policy: 'require-positive-evidence',
        allowEmptyEvidence: false,
      },
      probeEvidence: signals.probeEvidence,
      screenshot,
      lifecycle,
      failures: finalFailures,
    };
    return summary;
  };

  const preflightOk = projectValid && cli.found;
  if (!projectValid) failures.push(`project-dir-not-found: ${projectDir}`);
  if (!cli.found) failures.push(`wechatide-cli-not-found: ${cli.cliPath} (source=${cli.source})`);

  fs.mkdirSync(outDir, { recursive: true });

  const invokeRunner = async ({ id, tool, args, command = null, commandIndex = null }) => {
    try {
      const rawResult = await runner({
        id,
        tool,
        file: cli.cliPath,
        args,
        command,
        commandIndex,
        timeoutMs,
      });
      return normalizeRunnerResult(rawResult);
    } catch (error) {
      return { exitCode: null, stdout: '', stderr: '', error: `runner-threw: ${errorText(error)}`, signal: null };
    }
  };

  const persistRaw = (baseId, runResult) => {
    const outFile = `${baseId}.out`;
    const errFile = `${baseId}.err`;
    writeTextFile(path.join(outDir, outFile), runResult.stdout);
    writeTextFile(path.join(outDir, errFile), runResult.stderr);
    return { outFile, errFile };
  };

  const consoleArgsFor = (command) => ['-c', WECHATIDE_CLIENT, 'get_simulator_console', '--project', projectDir, '--command', command];

  const runReadinessPoll = async (step) => {
    const phase = step.readinessPhase;
    const budgetMs = Number.isFinite(step.readinessBudgetMs) && step.readinessBudgetMs >= 0 ? step.readinessBudgetMs : 0;
    // 就绪轮询始终覆盖默认 audit 前缀（即使自定义 filter 不含它们），确保能观察到期待的正向证据行。
    const readinessFilters = [...new Set([...filters, ...DEFAULT_FILTERS])];
    const pollSpecs = readinessFilters.map((filter) => ({
      filter,
      command: buildLiteralGrepCommand(filter, { lineNumbers: true }),
    }));
    const entry = {
      phase: step.id,
      budgetMs,
      pollIntervalMs,
      maxAttempts: MAX_READINESS_ATTEMPTS,
      commands: pollSpecs.map((spec) => spec.command),
      attempts: 0,
      elapsedMs: 0,
      ready: false,
      timedOut: false,
      skipped: budgetMs <= 0,
      capturedLineCount: 0,
      rounds: [],
    };
    if (phase === 'open' || phase === 'refresh') readiness[phase] = entry;
    if (budgetMs <= 0) return;

    const startedAt = nowMs();
    let logicalElapsedMs = 0;
    let polledLines = [];
    while (entry.attempts < MAX_READINESS_ATTEMPTS) {
      entry.attempts += 1;
      const attemptNo = entry.attempts;
      const round = {
        attempt: attemptNo,
        elapsedMs: 0,
        ready: false,
        missing: [],
        lineCount: 0,
        commands: [],
      };
      const roundLines = [];
      for (let i = 0; i < pollSpecs.length; i += 1) {
        const spec = pollSpecs[i];
        const args = consoleArgsFor(spec.command);
        const baseId = `${step.id}-ready-${attemptNo}-${i + 1}`;
        const runResult = await invokeRunner({
          id: `${step.id}-ready`,
          tool: 'get_simulator_console',
          args,
          command: spec.command,
          commandIndex: i,
        });
        const { outFile, errFile } = persistRaw(baseId, runResult);
        const parsed = parseWechatideJson(runResult.stdout);
        const failure = validateStepResult({ tool: 'get_simulator_console' }, runResult, parsed);
        const envelope = parsed.parseOk && parsed.value && typeof parsed.value === 'object' ? parsed.value : null;
        const result = envelope ? envelope.result : undefined;
        let matched = [];
        let rawLineCount = 0;
        if (isConsoleResultShape(result)) {
          const parsedLines = parseConsoleResult(result);
          rawLineCount = parsedLines.length;
          matched = filterConsoleLines({ kind: 'audit', match: spec.filter }, parsedLines);
          roundLines.push(...matched);
        }
        round.commands.push({
          command: spec.command,
          exitCode: runResult.exitCode,
          ok: failure === null,
          failure,
          outFile,
          errFile,
          rawLineCount,
          lineCount: matched.length,
        });
      }
      polledLines = mergeLineLists(polledLines, roundLines);
      // 轮询捕获的 console 行并入 console.audit，避免轮询与正式采集之间缓冲旋转导致正向证据丢失。
      if (roundLines.length > 0) consoleLines.audit = mergeLineLists(consoleLines.audit, roundLines);
      const pollSignals = deriveProbeSignals(polledLines, []);
      const evidence = pollSignals.positiveEvidence;
      round.lineCount = polledLines.length;
      entry.capturedLineCount = polledLines.length;
      round.ready = evidence.ok;
      round.missing = evidence.missing.slice();
      const realElapsedMs = Math.max(0, nowMs() - startedAt);
      const elapsedMs = Math.max(realElapsedMs, logicalElapsedMs);
      round.elapsedMs = elapsedMs;
      entry.elapsedMs = elapsedMs;
      entry.rounds.push(round);
      if (round.ready) {
        entry.ready = true;
        return;
      }
      if (elapsedMs >= budgetMs) {
        entry.timedOut = true;
        return;
      }
      const delay = Math.max(1, Math.min(backoffDelayMs(pollIntervalMs, attemptNo), budgetMs - elapsedMs));
      logicalElapsedMs = elapsedMs + delay;
      await sleep(delay);
    }
    entry.timedOut = true;
  };

  if (preflightOk) {
    const plannedSteps = buildProbeSteps({
      projectDir,
      outDir,
      filters,
      errorPattern,
      skillVersion,
      openWaitMs,
      refreshWaitMs,
      closeWaitMs,
      screenshotName,
    });

    for (const step of plannedSteps) {
      const isConsoleStep = Array.isArray(step.consoleSpecs) && step.consoleSpecs.length > 0;
      const specs = isConsoleStep ? step.consoleSpecs : [{ command: null, kind: null, match: null }];
      const executed = [];
      for (let i = 0; i < specs.length; i += 1) {
        const spec = specs[i];
        const args = isConsoleStep ? consoleArgsFor(spec.command) : step.args;
        const baseId = specs.length === 1 ? step.id : `${step.id}-${i + 1}`;
        const runResult = await invokeRunner({
          id: step.id,
          tool: step.tool,
          args,
          command: isConsoleStep ? spec.command : null,
          commandIndex: isConsoleStep ? i : null,
        });
        const { outFile, errFile } = persistRaw(baseId, runResult);
        const parsed = parseWechatideJson(runResult.stdout);
        const envelope = parsed.parseOk && parsed.value && typeof parsed.value === 'object' ? parsed.value : null;
        const result = envelope ? envelope.result : undefined;
        const stepForValidation = isConsoleStep ? { tool: 'get_simulator_console' } : step;
        let failure = validateStepResult(stepForValidation, runResult, parsed);
        let rawLineCount = null;
        let lineCount = null;

        if (isConsoleStep && step.consoleKey && isConsoleResultShape(result)) {
          const parsedLines = parseConsoleResult(result);
          rawLineCount = parsedLines.length;
          const matched = filterConsoleLines(spec, parsedLines);
          lineCount = matched.length;
          consoleRawCounts[step.consoleKey] += parsedLines.length;
          const commandRecord = {
            command: spec.command,
            kind: spec.kind,
            match: spec.match,
            resultKind: Array.isArray(result) ? 'array' : 'string',
            rawLineCount: parsedLines.length,
            lineCount: matched.length,
          };
          // grep -i 命中返回 JSON 数组；per-command 记录保留原始数组供人工核对。
          if (Array.isArray(result)) commandRecord.rawArray = result.slice();
          consoleCommandRecords[step.consoleKey].push(commandRecord);
          consoleLines[step.consoleKey] = mergeLineLists(consoleLines[step.consoleKey], matched);
        }

        if (!isConsoleStep) {
          if (step.id === '01-status') {
            const info = extractStatusEnvelope(result);
            lifecycle.loginExpiredBefore = info.loginExpired;
            lifecycle.loginSuccessBefore = info.success;
            lifecycle.skillVersionReported = info.skillVersion;
            lifecycle.versionRelation = info.versionRelation;
          } else if (step.id === '02-projects-before') {
            lifecycle.projectsBeforeCount = extractProjectCount(result);
          } else if (step.id === '03-open') {
            const info = extractSuccessObject(result);
            if (info) {
              lifecycle.winId = typeof info.winId === 'string' ? info.winId : null;
              lifecycle.openType = typeof info.type === 'string' ? info.type : null;
            }
          } else if (step.id === '04-refresh') {
            const info = extractSuccessObject(result);
            lifecycle.refreshSuccess = info && typeof info.success === 'boolean' ? info.success : null;
          } else if (step.id === '10-screenshot') {
            const info = extractSuccessObject(result);
            if (info) {
              screenshot.success = typeof info.success === 'boolean' ? info.success : null;
              screenshot.path = typeof info.path === 'string' ? info.path : null;
              screenshot.imageWidth = typeof info.imageWidth === 'number' ? info.imageWidth : null;
              screenshot.imageHeight = typeof info.imageHeight === 'number' ? info.imageHeight : null;
              screenshot.pathInsideOutDir = screenshot.path ? isPathInsideOrEqual(screenshot.path, outDir) : null;
            }
            if (failure === null) {
              if (screenshot.path && screenshot.pathInsideOutDir === false) {
                failure = 'screenshot-path-outside-out-dir';
              } else {
                const bytes = fileSize(screenshotPath);
                const exists = Boolean(fileExists(screenshotPath)) && bytes >= 0;
                screenshot.fileExists = exists;
                screenshot.fileBytes = bytes >= 0 ? bytes : null;
                if (!exists) failure = 'screenshot-file-missing';
                else if (bytes <= 0) failure = 'screenshot-file-empty';
              }
            }
          } else if (step.id === '11-close') {
            const info = extractSuccessObject(result);
            lifecycle.closeSuccess = info && typeof info.success === 'boolean' ? info.success : null;
          } else if (step.id === '12-projects-after') {
            lifecycle.projectsAfterCount = extractProjectCount(result);
          } else if (step.id === '13-status-after') {
            const info = extractStatusEnvelope(result);
            lifecycle.loginExpiredAfter = info.loginExpired;
            lifecycle.loginSuccessAfter = info.success;
            lifecycle.skillVersionAfter = info.skillVersion;
            lifecycle.versionRelationAfter = info.versionRelation;
          }
        }

        executed.push({
          spec,
          args,
          exitCode: runResult.exitCode,
          stdoutBytes: Buffer.byteLength(runResult.stdout, 'utf8'),
          stderrBytes: Buffer.byteLength(runResult.stderr, 'utf8'),
          outFile,
          errFile,
          failure,
          rawLineCount,
          lineCount,
        });
      }

      const commands = executed.map((item) => ({
        command: item.spec.command ?? null,
        args: item.args,
        exitCode: item.exitCode,
        ok: item.failure === null,
        outFile: item.outFile,
        errFile: item.errFile,
        stdoutBytes: item.stdoutBytes,
        stderrBytes: item.stderrBytes,
        failure: item.failure,
        rawLineCount: item.rawLineCount,
        lineCount: item.lineCount,
      }));
      const failedCommand = commands.find((item) => item.failure !== null) || null;
      const stepFailure = failedCommand ? failedCommand.failure : null;
      const nonZero = commands.find((item) => item.exitCode !== 0);
      const aggregateExitCode = commands.length > 0 && commands.every((item) => item.exitCode === 0) ? 0 : (nonZero ? nonZero.exitCode : null);
      const stepSummary = {
        id: step.id,
        tool: step.tool,
        args: executed.length === 1 ? executed[0].args : null,
        commands,
        exitCode: aggregateExitCode,
        ok: stepFailure === null,
        outFile: commands.length > 0 ? commands[0].outFile : null,
        errFile: commands.length > 0 ? commands[0].errFile : null,
        outFiles: commands.map((item) => item.outFile),
        errFiles: commands.map((item) => item.errFile),
        stdoutBytes: commands.reduce((sum, item) => sum + item.stdoutBytes, 0),
        stderrBytes: commands.reduce((sum, item) => sum + item.stderrBytes, 0),
        failure: stepFailure,
      };
      steps.push(stepSummary);

      if (stepFailure !== null) {
        failures.push(`step-failed: ${step.id}: ${stepFailure}`);
        if (step.id === '01-status') {
          aborted.reason = 'status-preflight-failed';
          break;
        }
      } else {
        if (step.readinessPhase && (step.readinessPhase === 'open' || step.readinessPhase === 'refresh')) {
          await runReadinessPoll(step);
        }
        if (step.waitAfterMs > 0) {
          appliedWaits.push({ after: step.id, ms: step.waitAfterMs });
          await sleep(step.waitAfterMs);
        }
      }
    }
  }

  const summary = buildSummary(preflightOk);
  writeTextFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  return {
    ok: summary.ok,
    exitCode: summary.exitCode,
    status: summary.status,
    summary,
    summaryPath,
  };
}

// ---------------------------------------------------------------------------
// CLI 入口
// ---------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2), deps = {}) {
  const writeStdout = deps.writeStdout || ((text) => process.stdout.write(text));
  const writeStderr = deps.writeStderr || ((text) => process.stderr.write(text));

  let options;
  try {
    options = parseProbeArgs(argv);
  } catch (error) {
    writeStderr(`[${TOOL_NAME}] usage-error: ${error instanceof Error ? error.message : String(error)}\n`);
    writeStderr(`${formatUsage()}\n`);
    return EXIT_USAGE_ERROR;
  }
  if (options.help) {
    writeStdout(`${formatUsage()}\n`);
    return EXIT_OK;
  }

  try {
    const result = await runWxL3EngineProbe({ ...options, ...deps });
    writeStdout(`${JSON.stringify(result.summary, null, 2)}\n`);
    if (!result.ok) {
      const reason = result.summary.failures.join('; ') || 'unknown';
      writeStderr(`[${TOOL_NAME}] fail-closed (${result.summary.evidenceTag || EVIDENCE_TAG}): ${reason}\n`);
    }
    return result.exitCode;
  } catch (error) {
    writeStderr(`[${TOOL_NAME}] error: ${error instanceof Error ? error.message : String(error)}\n`);
    return EXIT_USAGE_ERROR;
  }
}

function isDirectInvocation() {
  const entry = process.argv[1];
  if (!entry) return false;
  const entryPath = path.resolve(entry);
  const selfPath = fileURLToPath(import.meta.url);
  if (process.platform === 'win32') return entryPath.toLowerCase() === selfPath.toLowerCase();
  return entryPath === selfPath;
}

if (isDirectInvocation()) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    process.stderr.write(`[${TOOL_NAME}] fatal: ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
    process.exitCode = EXIT_USAGE_ERROR;
  });
}
