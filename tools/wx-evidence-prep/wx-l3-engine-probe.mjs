#!/usr/bin/env node
// 微信小游戏 L3 模拟器引擎探针取证脚本（M436，M423 计划 T5 的复用执行器）。
//
// 依据 docs/07 §8.2 四层证据铁律：本脚本只产出 [证据层级: L3-模拟器]
// （[L3-模拟器]）口径的模拟器观察；模拟器数字不作性能门，不构成真机结论。
//
// 行为约定：
// - 纯 Node、零第三方依赖；runner / sleep / fileExists / isDirectory / now 均可注入，
//   测试用 fake runner，不启动真实微信开发者工具模拟器。
// - 给定绝对 project 目录、out 目录与过滤 pattern(s)，按固定顺序调用 wechatide CLI
//   （长路径形态；--wechatide > WECHATIDE_CLI / WECHATIDE_PATH > 默认长路径），
//   每步原始 stdout/stderr 原样落盘到 out 目录（<id>.out / <id>.err），再解析写
//   summary.json。
// - fail-closed：缺 wechatide CLI、工程目录不存在、登录过期/状态未知/版本失配、命令非零退出、
//   spawn 错误、JSON 解析失败、结果 success!==true、console error 行非空、截图未落盘/为空/越界、
//   负向探针信号（probe wasm unavailable/error/instantiate failed、probe loadFont
//   unavailable/error/family=null、mount failed）出现，均令 ok=false 且以非零退出码结束；
//   正向 flag 只认正向证据（instantiate ok + 非空 family），绝不把 skipped/失败/不可用输出伪造成成功信号。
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
export const DEFAULT_ERROR_PATTERN = 'error|exception|TypeError|ReferenceError|Uncaught|RET_NOT_EXISTS|warm-manifest|only support file type';
export const DEFAULT_OPEN_WAIT_MS = 8000;
export const DEFAULT_REFRESH_WAIT_MS = 12000;
export const DEFAULT_CLOSE_WAIT_MS = 2000;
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
    '  --filter <pattern>       控制台关键行过滤（按字面量处理，可重复；默认 audit-wx-build、audit-wx-engine）',
    '  --error-pattern <ere>    console-error 的 grep -iE 模式（默认含 error/exception/TypeError/ReferenceError/Uncaught/RET_NOT_EXISTS/warm-manifest/only support file type）',
    '  --wechatide <path>       wechatide CLI 路径（优先级：本参数 > 环境变量 > 默认长路径）',
    '  --skill-version <ver>    check_wechatide_status --skill-version（默认 0.4.2）',
    '  --open-wait-ms <ms>      open_project_window 后等待毫秒数（默认 8000）',
    '  --refresh-wait-ms <ms>   simulator_refresh 后等待毫秒数（默认 12000）',
    '  --close-wait-ms <ms>     close_project_window 后等待毫秒数（默认 2000）',
    '  --screenshot-name <name> 截图文件名（默认 simulator.png，仅写 out 目录）',
    '  --summary-name <name>    summary 文件名（默认 summary.json）',
    '  --timeout-ms <ms>        单条 wechatide 命令超时（默认 120000）',
    '  --help, -h               显示本帮助',
    '',
    '环境变量：WECHATIDE_CLI（优先）、WECHATIDE_PATH；均低于 --wechatide，高于默认长路径。',
    `默认 wechatide 长路径：${DEFAULT_WECHATIDE_CLI}`,
    '固定参数：-c dsh（client 名固定；不提供覆盖开关）。',
    `证据层级：${EVIDENCE_TAG}（${LAYER_TAG}）；模拟器数字不作性能门，不声称真机结论。`,
    '退出码：0=采集完成、console error 为空且无负向探针信号；1=命令失败/结果异常/console error/负向探针信号/截图落盘失败（fail-closed）；2=参数或环境错误。',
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
    errorPattern: DEFAULT_ERROR_PATTERN,
    wechatide: null,
    skillVersion: DEFAULT_SKILL_VERSION,
    openWaitMs: DEFAULT_OPEN_WAIT_MS,
    refreshWaitMs: DEFAULT_REFRESH_WAIT_MS,
    closeWaitMs: DEFAULT_CLOSE_WAIT_MS,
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
      raw.errorPattern = value;
    } else if (flag === '--wechatide') {
      if (CONTROL_CHARS_RE.test(value)) throw new Error('--wechatide 不得包含控制字符');
      raw.wechatide = value;
    } else if (flag === '--skill-version') {
      if (CONTROL_CHARS_RE.test(value)) throw new Error('--skill-version 不得包含控制字符');
      raw.skillVersion = value;
    } else if (flag === '--open-wait-ms') raw.openWaitMs = parseNonNegativeInt(value, flag);
    else if (flag === '--refresh-wait-ms') raw.refreshWaitMs = parseNonNegativeInt(value, flag);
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

  return {
    help: false,
    projectDir,
    outDir,
    filters,
    errorPattern: raw.errorPattern,
    wechatideCli: raw.wechatide,
    skillVersion: raw.skillVersion,
    openWaitMs: raw.openWaitMs,
    refreshWaitMs: raw.refreshWaitMs,
    closeWaitMs: raw.closeWaitMs,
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

/** 解析 get_simulator_console 的 result 字符串（M404 行格式：`<lineNo>:["[level]","message"]`）。 */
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

function lineKey(line) {
  return `${line.line === null ? 'x' : line.line}\u0000${line.message}`;
}

function mergeLineLists(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const line of list || []) {
      const key = lineKey(line);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(line);
    }
  }
  return out;
}

function quoteShellSingle(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** 过滤 pattern 按字面量转义为 grep ERE，避免调用方传入的元字符改变匹配语义。 */
export function escapeEreLiteral(pattern) {
  return String(pattern).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

export function buildFilterEre(filters) {
  const list = Array.isArray(filters) && filters.length > 0 ? filters : DEFAULT_FILTERS;
  return list.map(escapeEreLiteral).join('|');
}

export function buildConsoleAuditCommand(filters) {
  return `grep -nE ${quoteShellSingle(buildFilterEre(filters))}`;
}

export function buildErrorCommand(errorPattern) {
  const pattern = typeof errorPattern === 'string' && errorPattern.length > 0 ? errorPattern : DEFAULT_ERROR_PATTERN;
  return `grep -iE ${quoteShellSingle(pattern)}`;
}

/** 由解析后的 console 行推导关键行、覆盖 flag 与探针证据；正向 flag 只认正向证据，skipped/负向行不算成功信号。 */
export function deriveProbeSignals(lines, errorLines = []) {
  const list = (Array.isArray(lines) ? lines : []).filter((entry) => entry && typeof entry.message === 'string');
  const messages = list.map((entry) => entry.message);
  const auditWxBuild = list.filter((entry) => /\[audit-wx-build\]/.test(entry.message));
  const auditWxEngine = list.filter((entry) => /\[audit-wx-engine\]/.test(entry.message));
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

  return {
    keyLines: { auditWxBuild, auditWxEngine },
    flags: {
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
    },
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

/** 固定顺序的 wechatide 工具序列（对齐 M404 l3-m404.ps1 与 M423 T5）。 */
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
  const allCommand = 'grep -n .';
  const auditCommand = buildConsoleAuditCommand(filters);
  const errorCommand = buildErrorCommand(errorPattern);
  const wasmCommand = 'grep -n wasm';
  const loadFontCommand = 'grep -n loadFont';

  return [
    { id: '01-status', tool: 'check_wechatide_status', consoleKey: null, args: [...client, 'check_wechatide_status', '--skill-version', skillVersion], waitAfterMs: 0 },
    { id: '02-projects-before', tool: 'project_list', consoleKey: null, args: [...client, 'project_list', '--scope', 'all'], waitAfterMs: 0 },
    { id: '03-open', tool: 'open_project_window', consoleKey: null, args: [...client, 'open_project_window', ...project, '--window-mode', 'liteMode'], waitAfterMs: openWaitMs },
    { id: '04-refresh', tool: 'simulator_refresh', consoleKey: null, args: [...client, 'simulator_refresh', ...project], waitAfterMs: refreshWaitMs },
    { id: '05-console-all', tool: 'get_simulator_console', consoleKey: 'all', consoleCommand: allCommand, args: [...client, 'get_simulator_console', ...project, '--command', allCommand], waitAfterMs: 0 },
    { id: '06-console-audit', tool: 'get_simulator_console', consoleKey: 'audit', consoleCommand: auditCommand, args: [...client, 'get_simulator_console', ...project, '--command', auditCommand], waitAfterMs: 0 },
    { id: '07-console-error', tool: 'get_simulator_console', consoleKey: 'error', consoleCommand: errorCommand, args: [...client, 'get_simulator_console', ...project, '--command', errorCommand], waitAfterMs: 0 },
    { id: '08-console-wasm', tool: 'get_simulator_console', consoleKey: 'wasm', consoleCommand: wasmCommand, args: [...client, 'get_simulator_console', ...project, '--command', wasmCommand], waitAfterMs: 0 },
    { id: '09-console-loadfont', tool: 'get_simulator_console', consoleKey: 'loadFont', consoleCommand: loadFontCommand, args: [...client, 'get_simulator_console', ...project, '--command', loadFontCommand], waitAfterMs: 0 },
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
    return typeof result === 'string' ? null : 'console-result-not-string';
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

/**
 * 执行一轮 L3 模拟器引擎探针采集。
 * 接受 parseProbeArgs 的输出字段，另支持注入：
 *   runner({ id, tool, file, args, timeoutMs }) => { exitCode, stdout, stderr, error }
 *   sleep(ms)、fileExists(p)、isDirectory(p)、now()、env、timeoutMs、waits 等。
 * 返回 { ok, exitCode, status, summary, summaryPath }。
 */
export async function runWxL3EngineProbe(options = {}) {
  const {
    runner = createDefaultRunner({ timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS }),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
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
  }
  const errorPattern = typeof options.errorPattern === 'string' && options.errorPattern.length > 0 ? options.errorPattern : DEFAULT_ERROR_PATTERN;
  if (CONTROL_CHARS_RE.test(errorPattern)) throw new Error('errorPattern 不得包含控制字符');
  const skillVersion = typeof options.skillVersion === 'string' && options.skillVersion.length > 0 ? options.skillVersion : DEFAULT_SKILL_VERSION;
  const screenshotName = options.screenshotName ?? DEFAULT_SCREENSHOT_NAME;
  const summaryName = options.summaryName ?? DEFAULT_SUMMARY_NAME;
  assertBareFileName(screenshotName, 'screenshotName');
  assertBareFileName(summaryName, 'summaryName');
  const openWaitMs = Number.isFinite(options.openWaitMs) && options.openWaitMs >= 0 ? options.openWaitMs : DEFAULT_OPEN_WAIT_MS;
  const refreshWaitMs = Number.isFinite(options.refreshWaitMs) && options.refreshWaitMs >= 0 ? options.refreshWaitMs : DEFAULT_REFRESH_WAIT_MS;
  const closeWaitMs = Number.isFinite(options.closeWaitMs) && options.closeWaitMs >= 0 ? options.closeWaitMs : DEFAULT_CLOSE_WAIT_MS;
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
  const consoleCommands = {
    all: 'grep -n .',
    audit: buildConsoleAuditCommand(filters),
    error: buildErrorCommand(errorPattern),
    wasm: 'grep -n wasm',
    loadFont: 'grep -n loadFont',
  };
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
    const wechatLibLine = unionLines.find((line) => /^Wechat Lib:/i.test(line.message));
    const wechatLib = wechatLibLine ? wechatLibLine.message.replace(/^Wechat Lib:\s*/i, '').trim() : null;
    const finalFailures = failures.slice();
    if (errorLines.length > 0 && !finalFailures.some((item) => item.startsWith('console-error-lines:'))) {
      finalFailures.push(`console-error-lines: ${errorLines.length}`);
    }
    if (negativeSignals.length > 0 && !finalFailures.some((item) => item.startsWith('probe-negative-signals:'))) {
      finalFailures.push(`probe-negative-signals: ${negativeSignals.join(', ')}`);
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
      cli: {
        path: cli.cliPath,
        source: cli.source,
        found: cli.found,
      },
      waits: {
        openMs: openWaitMs,
        refreshMs: refreshWaitMs,
        closeMs: closeWaitMs,
        applied: appliedWaits,
      },
      aborted: aborted.reason,
      steps,
      console: {
        all: { command: consoleCommands.all, rawLineCount: consoleRawCounts.all, lineCount: consoleLines.all.length, lines: consoleLines.all },
        audit: {
          command: consoleCommands.audit,
          filterEre: buildFilterEre(filters),
          rawLineCount: consoleRawCounts.audit,
          lineCount: consoleLines.audit.length,
          lines: consoleLines.audit,
        },
        error: { command: consoleCommands.error, rawLineCount: consoleRawCounts.error, lineCount: consoleLines.error.length, lines: consoleLines.error },
        wasm: { command: consoleCommands.wasm, rawLineCount: consoleRawCounts.wasm, lineCount: consoleLines.wasm.length, lines: consoleLines.wasm },
        loadFont: { command: consoleCommands.loadFont, rawLineCount: consoleRawCounts.loadFont, lineCount: consoleLines.loadFont.length, lines: consoleLines.loadFont },
      },
      keyLines: signals.keyLines,
      errorLines,
      flags: signals.flags,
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
      let runResult;
      try {
        const rawResult = await runner({
          id: step.id,
          tool: step.tool,
          file: cli.cliPath,
          args: step.args,
          timeoutMs,
        });
        runResult = normalizeRunnerResult(rawResult);
      } catch (error) {
        runResult = { exitCode: null, stdout: '', stderr: '', error: `runner-threw: ${errorText(error)}`, signal: null };
      }
      const outFile = `${step.id}.out`;
      const errFile = `${step.id}.err`;
      writeTextFile(path.join(outDir, outFile), runResult.stdout);
      writeTextFile(path.join(outDir, errFile), runResult.stderr);

      const parsed = parseWechatideJson(runResult.stdout);
      const envelope = parsed.parseOk && parsed.value && typeof parsed.value === 'object' ? parsed.value : null;
      const result = envelope ? envelope.result : undefined;
      let failure = validateStepResult(step, runResult, parsed);

      if (step.consoleKey && typeof result === 'string') {
        const parsedLines = parseConsoleLines(result);
        consoleRawCounts[step.consoleKey] = parsedLines.length;
        if (step.consoleKey === 'audit') {
          consoleLines.audit = parsedLines.filter((line) => filters.some((filter) => line.message.includes(filter)));
        } else {
          consoleLines[step.consoleKey] = parsedLines;
        }
      }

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

      const stepSummary = {
        id: step.id,
        tool: step.tool,
        args: step.args,
        exitCode: runResult.exitCode,
        ok: failure === null,
        outFile,
        errFile,
        stdoutBytes: Buffer.byteLength(runResult.stdout, 'utf8'),
        stderrBytes: Buffer.byteLength(runResult.stderr, 'utf8'),
        failure,
      };
      steps.push(stepSummary);

      if (failure !== null) {
        failures.push(`step-failed: ${step.id}: ${failure}`);
        if (step.id === '01-status') {
          aborted.reason = 'status-preflight-failed';
          break;
        }
      } else if (step.waitAfterMs > 0) {
        appliedWaits.push({ after: step.id, ms: step.waitAfterMs });
        await sleep(step.waitAfterMs);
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
