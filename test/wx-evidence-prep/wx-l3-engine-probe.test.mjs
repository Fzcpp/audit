import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  AUDIT_ROOT,
  CORE_POSITIVE_FLAGS,
  DEFAULT_CLOSE_WAIT_MS,
  DEFAULT_ERROR_PATTERN,
  DEFAULT_ERROR_TERMS,
  DEFAULT_FILTERS,
  DEFAULT_OPEN_WAIT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REFRESH_WAIT_MS,
  DEFAULT_SKILL_VERSION,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WECHATIDE_CLI,
  ERROR_LEVEL_LITERAL,
  EVIDENCE_LAYER,
  EVIDENCE_TAG,
  EXIT_FAIL_CLOSED,
  EXIT_OK,
  EXIT_USAGE_ERROR,
  LAYER_TAG,
  MAX_READINESS_ATTEMPTS,
  REPORTS_DIR,
  REQUIRED_POSITIVE_FLAGS,
  SUMMARY_SCHEMA,
  assertLiteralTerm,
  buildConsoleAuditCommands,
  buildErrorCommands,
  buildErrorLevelCommand,
  buildLiteralGrepCommand,
  buildProbeSteps,
  createDefaultRunner,
  deriveProbeSignals,
  evaluatePositiveEvidence,
  formatUsage,
  isPathInsideOrEqual,
  main,
  mergeLineLists,
  parseConsoleLines,
  parseConsoleResult,
  parseErrorTerms,
  parseProbeArgs,
  parseWechatideJson,
  resolveWechatideCli,
  runWxL3EngineProbe,
  validateStepResult,
} from '../../tools/wx-evidence-prep/wx-l3-engine-probe.mjs';

const TOOL_PATH = fileURLToPath(new URL('../../tools/wx-evidence-prep/wx-l3-engine-probe.mjs', import.meta.url));

const STEP_IDS = [
  '01-status',
  '02-projects-before',
  '03-open',
  '04-refresh',
  '05-console-all',
  '06-console-audit',
  '07-console-error',
  '08-console-wasm',
  '09-console-loadfont',
  '10-screenshot',
  '11-close',
  '12-projects-after',
  '13-status-after',
];

// M446 真实 L3 run2 / M404 l3-m404.ps1 实测输出形态的夹具（行号/level/正文与报告一致）。
// 注意：line 4/5/6 不含 `.`（真实 CLI 的 `grep -n .` 是字面量点匹配，会省略 4-6 行）。
const FULL_CONSOLE_ENTRIES = [
  { line: 1, level: 'info', message: 'Wechat Lib:3.18.3, 2026.12.23 17:30:42' },
  {
    line: 2,
    level: 'warn',
    message: '小程序基础库从 3.7.0 起正式支持 HarmonyOS 平台，开发者可通过 wx.getDeviceInfo() 判断平台进行兼容处理，让小程序在 HarmonyOS 也获得最佳体验，查看指引[https://developers.weixin.qq.com/community/develop/doc/00008e041106f0259bb33530164409]',
  },
  {
    line: 3,
    level: 'log',
    message: '[audit-wx-engine] boot prewarm ok bootPrewarmMs=171.6 wasmLayoutMs=114.3 wasmFontMs=35.8 kernelEmptyStepMs=21.5 moduleLoadMs=36.1 clock=performance',
  },
  { line: 4, level: 'log', message: '[audit-wx-build] subpackage loaded: audit-smoke' },
  { line: 5, level: 'log', message: '[audit-wx-build] air1 sections=2 bytes=168 pool=ok poolCount=1 name=audit-smoke' },
  { line: 6, level: 'log', message: '[audit-wx-build] probe loadFont family=Arial' },
  { line: 7, level: 'log', message: '[audit-wx-build] probe canvas2d ok measure=11.699981689453125' },
  {
    line: 8,
    level: 'log',
    message: '[audit-wx-build] probe wasm instantiate ok: audit_layout_kernel.wasm exports=memory,audit_aux_capacity,audit_aux_ensure_capacity,audit_aux_ptr,audit_box_count,audit_debug_slot_len,audit_debug_text_count,audit_input_capacity,audit_input_ensure_capacity,audit_input_ptr,audit_output_ptr,audit_output_stride,audit_session_count,audit_session_exists,audit_session_free,audit_session_new,audit_status,audit_step,audit_style_capacity,audit_style_ensure_capacity,audit_style_ptr,__data_end,__heap_base',
  },
  {
    line: 9,
    level: 'log',
    message: '[audit-wx-build] probe wasm instantiate ok: audit_font_shaper.wasm exports=memory,fs_advance_of,fs_ascender_px,fs_check_shaping,fs_descender_px,fs_fill_advances,fs_font_hash,fs_input_capacity,fs_input_ensure_capacity,fs_input_ptr,fs_kern_of,fs_line_height_px,fs_output_ptr,fs_parse_face,fs_units_per_em,__data_end,__heap_base',
  },
];

// M446 run 1 现场：console 只有 line 1。
const INITIAL_CONSOLE_ENTRIES = [FULL_CONSOLE_ENTRIES[0]];

function consoleBody(entry) {
  return JSON.stringify([`[${entry.level}]`, entry.message]);
}

function numberedConsoleText(entries) {
  return entries.map((entry) => `${entry.line}:${consoleBody(entry)}`).join('\n');
}

const STATUS_OK_RESULT = Object.freeze({
  success: true,
  loginExpired: false,
  skillVersion: '0.4.2',
  versionRelation: 'equal',
});

function makeTempDir(t, prefix = 'wx-l3-probe-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupFixture(t) {
  const root = makeTempDir(t);
  const projectDir = path.join(root, 'project');
  const outDir = path.join(root, 'out');
  fs.mkdirSync(projectDir, { recursive: true });
  return { root, projectDir, outDir };
}

function makeFakeCli(t, root) {
  const cliPath = path.join(root, 'wechatide.cmd');
  fs.writeFileSync(cliPath, '@echo off\r\n', 'utf8');
  return cliPath;
}

function jsonEnvelope(tool, result, { bom = true, prefix = '' } = {}) {
  const body = JSON.stringify({ ok: true, tool, clientName: 'dsh', result }, null, 2);
  return `${prefix}${bom ? '\ufeff' : ''}${body}`;
}

// ---------------------------------------------------------------------------
// fake runner：模拟真实 wechatide 0.4.2 的 get_simulator_console --command 语义
// - 字面量 substring 匹配（不是正则：`.` 只匹配字面点，`|` 不是交替）
// - 只支持独立 -n / -i；-E / -iE / -in / 管道 / 多 -e / 组合 flag 返回空并记入 invalidCommands
// - 实测（M446 diag2）：-n 命中返回 `N:["[level]","message"]` 字符串；-i 命中返回 JSON 数组
//   `["[level]","message"]`（多命中扁平展开为 `["[level]","message",...]`）；无命中返回 ""
// ---------------------------------------------------------------------------

function tokenizeGrepCommand(command) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let started = false;
  for (const ch of String(command)) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(cur);
        cur = '';
        started = false;
      }
      continue;
    }
    cur += ch;
    started = true;
  }
  if (quote) return { tokens, error: 'unterminated-quote' };
  if (started) tokens.push(cur);
  return { tokens, error: null };
}

function parseRealConsoleGrep(command) {
  if (typeof command !== 'string' || !command.trim()) return { valid: false, reason: 'empty-command' };
  const tokenized = tokenizeGrepCommand(command);
  if (tokenized.error) return { valid: false, reason: tokenized.error };
  const tokens = tokenized.tokens;
  if (tokens.length === 0 || tokens[0] !== 'grep') return { valid: false, reason: 'not-grep' };
  let lineNumbers = false;
  let ignoreCase = false;
  const patterns = [];
  for (const token of tokens.slice(1)) {
    if (token === '-n') lineNumbers = true;
    else if (token === '-i') ignoreCase = true;
    else if (token.startsWith('-')) return { valid: false, reason: `unsupported-flag:${token}` };
    else patterns.push(token);
  }
  if (patterns.length !== 1) return { valid: false, reason: `unsupported-pattern-count:${patterns.length}` };
  const pattern = patterns[0];
  if (pattern.length === 0) return { valid: false, reason: 'empty-pattern' };
  if (/[|&;<>`$]/.test(pattern)) return { valid: false, reason: 'unsupported-shell-metachar' };
  return { valid: true, lineNumbers, ignoreCase, pattern };
}

function assertAllConsoleCallsUseLiteralGrep(calls) {
  for (const call of calls) {
    if (call.tool !== 'get_simulator_console') continue;
    const parsed = parseRealConsoleGrep(call.command);
    assert.equal(parsed.valid, true, `非法 console 命令：${call.command} (${parsed.reason})`);
    assert.equal(/-(?:E|iE|nE|in|e)(?:\s|$)/.test(call.command), false, `命令含禁用 flag：${call.command}`);
    assert.equal(call.command.includes('|'), false, `命令含管道交替：${call.command}`);
  }
}

/**
 * fake runner：默认返回 M446 run2 的 9 行完整 console；可配置：
 * - consoleEntries：替换完整日志
 * - initialConsoleEntries：轮询应期返回的初始日志（默认仅 line 1）
 * - withholdAfterOpen / withholdAfterRefresh：open/refresh 后前 N 次 console 调用只返回初始日志
 * - overrides：按 call.id / call.tool 覆盖
 */
function makeFakeRunner(options = {}) {
  const calls = [];
  const invalidCommands = [];
  const fullEntries = Array.isArray(options.consoleEntries) ? options.consoleEntries : FULL_CONSOLE_ENTRIES;
  const initialEntries = Array.isArray(options.initialConsoleEntries) ? options.initialConsoleEntries : INITIAL_CONSOLE_ENTRIES;
  const withholdAfterOpen = Number.isFinite(options.withholdAfterOpen) ? options.withholdAfterOpen : 0;
  const withholdAfterRefresh = Number.isFinite(options.withholdAfterRefresh) ? options.withholdAfterRefresh : 0;
  const overrides = options.overrides || {};
  let phase = 'initial';
  let openConsoleCalls = 0;
  let refreshConsoleCalls = 0;

  const consoleResultFor = (command) => {
    const parsed = parseRealConsoleGrep(command);
    if (!parsed.valid) {
      invalidCommands.push({ command, reason: parsed.reason });
      return '';
    }
    let entries = fullEntries;
    if (phase === 'open') {
      openConsoleCalls += 1;
      if (openConsoleCalls <= withholdAfterOpen) entries = initialEntries;
    } else if (phase === 'refresh') {
      refreshConsoleCalls += 1;
      if (refreshConsoleCalls <= withholdAfterRefresh) entries = initialEntries;
    }
    const matched = entries.filter((entry) => {
      const body = consoleBody(entry);
      return parsed.ignoreCase
        ? body.toLowerCase().includes(parsed.pattern.toLowerCase())
        : body.includes(parsed.pattern);
    });
    if (matched.length === 0) return '';
    if (parsed.lineNumbers) {
      return matched.map((entry) => `${entry.line}:${consoleBody(entry)}`).join('\n');
    }
    // 真实 CLI 实测：grep -i 命中返回无行号 JSON 数组（档位 + 消息），多命中按对扁平展开
    return matched.flatMap((entry) => [`[${entry.level}]`, entry.message]);
  };

  const runner = async (call) => {
    calls.push(call);
    if (typeof overrides[call.id] === 'function') return overrides[call.id](call);
    if (typeof overrides[call.tool] === 'function') return overrides[call.tool](call);
    switch (call.tool) {
      case 'check_wechatide_status':
        return { exitCode: 0, stdout: jsonEnvelope('check_wechatide_status', { ...STATUS_OK_RESULT }), stderr: '' };
      case 'project_list':
        return {
          exitCode: 0,
          stdout: jsonEnvelope('project_list', {
            success: true,
            scope: 'all',
            count: 1,
            projects: [{ projectPath: 'C:\\fixture\\minigame', projectName: 'fixture' }],
          }),
          stderr: '',
        };
      case 'open_project_window':
        phase = 'open';
        openConsoleCalls = 0;
        return { exitCode: 0, stdout: jsonEnvelope('open_project_window', { success: true, type: 'newopen', winId: 's0' }), stderr: '' };
      case 'simulator_refresh':
        phase = 'refresh';
        refreshConsoleCalls = 0;
        return { exitCode: 0, stdout: jsonEnvelope('simulator_refresh', { success: true }), stderr: '' };
      case 'close_project_window':
        phase = 'closed';
        return { exitCode: 0, stdout: jsonEnvelope('close_project_window', { success: true, winId: 's0' }), stderr: '' };
      case 'simulator_screenshot': {
        const pathIndex = call.args.indexOf('--path');
        const requested = pathIndex >= 0 ? call.args[pathIndex + 1] : '';
        if (requested && fs.existsSync(path.dirname(requested))) {
          fs.writeFileSync(requested, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        }
        return {
          exitCode: 0,
          stdout: jsonEnvelope('simulator_screenshot', {
            success: true,
            path: requested || path.join(path.dirname(requested), 'simulator.png'),
            imageWidth: 355,
            imageHeight: 769,
          }),
          stderr: '',
        };
      }
      case 'get_simulator_console': {
        const commandIndex = call.args.indexOf('--command');
        const command = commandIndex >= 0 ? call.args[commandIndex + 1] : '';
        return {
          exitCode: 0,
          stdout: jsonEnvelope('get_simulator_console', consoleResultFor(command)),
          stderr: '',
        };
      }
      default:
        throw new Error(`unexpected tool ${call.tool}`);
    }
  };
  return { runner, calls, invalidCommands };
}

test('parseProbeArgs：必填/默认值/重复 filter/绝对 project/字面量校验/文件名与 reports 守卫', (t) => {
  const root = makeTempDir(t, 'wx-l3-args-');
  const projectDir = path.join(root, 'project');
  const outDir = path.join(root, 'out');

  const parsed = parseProbeArgs(['--project', projectDir, '--out', outDir]);
  assert.equal(parsed.help, false);
  assert.equal(parsed.projectDir, path.resolve(projectDir));
  assert.equal(parsed.outDir, path.resolve(outDir));
  assert.deepEqual(parsed.filters, [...DEFAULT_FILTERS]);
  assert.deepEqual(parsed.filters, ['audit-wx-build', 'audit-wx-engine']);
  assert.equal(parsed.errorPattern, DEFAULT_ERROR_PATTERN);
  assert.deepEqual(parsed.errorTerms, [...DEFAULT_ERROR_TERMS]);
  assert.equal(parsed.skillVersion, '0.4.2');
  assert.equal(parsed.openWaitMs, 8000);
  assert.equal(parsed.openWaitMs, DEFAULT_OPEN_WAIT_MS);
  assert.equal(parsed.refreshWaitMs, 60000);
  assert.equal(parsed.refreshWaitMs, DEFAULT_REFRESH_WAIT_MS);
  assert.equal(parsed.closeWaitMs, 2000);
  assert.equal(parsed.closeWaitMs, DEFAULT_CLOSE_WAIT_MS);
  assert.equal(parsed.pollIntervalMs, 1000);
  assert.equal(parsed.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS);
  assert.equal(parsed.timeoutMs, 120000);
  assert.equal(parsed.timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(parsed.screenshotName, 'simulator.png');
  assert.equal(parsed.summaryName, 'summary.json');
  assert.equal(parsed.wechatideCli, null);

  const custom = parseProbeArgs([
    '--project', projectDir, '--out', outDir,
    '--filter', 'audit-wx-engine', '--filter=custom-[a]+',
    '--error-pattern', 'error|boom', '--error-pattern', 'kaboom',
    '--wechatide', 'C:\\wx\\wechatide.cmd',
    '--skill-version', '0.4.3',
    '--open-wait-ms', '0', '--refresh-wait-ms=1', '--close-wait-ms', '2',
    '--poll-interval-ms', '250',
    '--screenshot-name', 'shot.png', '--summary-name', 'summary-alt.json',
    '--timeout-ms', '5000',
  ]);
  assert.deepEqual(custom.filters, ['audit-wx-engine', 'custom-[a]+']);
  assert.equal(custom.errorPattern, 'error|boom|kaboom');
  assert.deepEqual(custom.errorTerms, ['error', 'boom', 'kaboom']);
  assert.equal(custom.wechatideCli, 'C:\\wx\\wechatide.cmd');
  assert.equal(custom.skillVersion, '0.4.3');
  assert.equal(custom.openWaitMs, 0);
  assert.equal(custom.refreshWaitMs, 1);
  assert.equal(custom.closeWaitMs, 2);
  assert.equal(custom.pollIntervalMs, 250);
  assert.equal(custom.screenshotName, 'shot.png');
  assert.equal(custom.summaryName, 'summary-alt.json');
  assert.equal(custom.timeoutMs, 5000);

  assert.deepEqual(parseProbeArgs(['--help']), { help: true });
  assert.deepEqual(parseProbeArgs(['--project', 'x', '-h']), { help: true });

  assert.throws(() => parseProbeArgs(['--out', outDir]), /缺少必填参数 --project/);
  assert.throws(() => parseProbeArgs(['--project', projectDir]), /缺少必填参数 --out/);
  assert.throws(() => parseProbeArgs(['--project', 'relative/project', '--out', outDir]), /--project 必须是绝对路径/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--bogus', '1']), /未知参数/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--allow-empty-evidence']), /未知参数/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--open-wait-ms', '-1']), /--open-wait-ms 需要非负整数/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--refresh-wait-ms', 'abc']), /--refresh-wait-ms 需要非负整数/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--poll-interval-ms', '0']), /--poll-interval-ms 超出允许范围/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--poll-interval-ms', 'abc']), /--poll-interval-ms 需要非负整数/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--timeout-ms', '0']), /--timeout-ms 超出允许范围/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--filter', '']), /参数值不能为空/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--filter', 'a|b']), /--filter 不得包含 \|/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--filter', '-E']), /--filter 不得以 - 开头/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--error-pattern', '-E']), /--error-pattern 不得以 - 开头/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--error-pattern', 'a\'b"c']), /--error-pattern 不得同时包含单引号与双引号/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--screenshot-name', '../evil.png']), /裸文件名/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--summary-name', 'nested/summary.json']), /裸文件名/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--filter']), /参数缺少值/);

  assert.throws(
    () => parseProbeArgs(['--project', projectDir, '--out', path.join(AUDIT_ROOT, 'reports', 'wx-l3-probe')]),
    /refuse-reports-write/,
  );
  assert.throws(
    () => parseProbeArgs(['--project', projectDir, '--out', REPORTS_DIR]),
    /refuse-reports-write/,
  );
  assert.throws(
    () => parseProbeArgs(['--project', projectDir, '--out', path.join(AUDIT_ROOT, 'RePoRtS', 'x')]),
    /refuse-reports-write/,
  );
  // reports/..hidden：path.relative 返回 "..hidden"（以 .. 开头但不在 reports 内），必须仍判为位于 reports 下
  assert.throws(
    () => parseProbeArgs(['--project', projectDir, '--out', path.join(AUDIT_ROOT, 'reports', '..hidden')]),
    /refuse-reports-write/,
  );
  assert.throws(
    () => parseProbeArgs(['--project', projectDir, '--out', path.join(AUDIT_ROOT, 'reports', '..deep', 'x')]),
    /refuse-reports-write/,
  );
  assert.equal(isPathInsideOrEqual(path.join(AUDIT_ROOT, 'reports', '..hidden'), path.join(AUDIT_ROOT, 'reports')), true);
  assert.equal(isPathInsideOrEqual(path.join(AUDIT_ROOT, 'reports', '..'), path.join(AUDIT_ROOT, 'reports')), false);
  assert.equal(isPathInsideOrEqual(path.join(AUDIT_ROOT, 'reports', '..', 'reports'), path.join(AUDIT_ROOT, 'reports')), true);

  // out 不得等于或位于 project 内
  assert.throws(
    () => parseProbeArgs(['--project', projectDir, '--out', projectDir]),
    /refuse-out-inside-project/,
  );
  assert.throws(
    () => parseProbeArgs(['--project', projectDir, '--out', path.join(projectDir, 'out')]),
    /refuse-out-inside-project/,
  );
  assert.throws(
    () => parseProbeArgs(['--project', projectDir, '--out', path.join(projectDir, '..hidden')]),
    /refuse-out-inside-project/,
  );
  assert.throws(
    () => parseProbeArgs(['--project', projectDir, '--out', path.join(projectDir, 'PROJECT-OUT')]),
    /refuse-out-inside-project/,
  );

  assert.equal(isPathInsideOrEqual(path.join(AUDIT_ROOT, 'reports'), path.join(AUDIT_ROOT, 'REPORTS')), true);
  assert.equal(isPathInsideOrEqual(path.join(AUDIT_ROOT, 'reports', 'x', 'y'), path.join(AUDIT_ROOT, 'reports')), true);
  assert.equal(isPathInsideOrEqual(path.join(AUDIT_ROOT, 'reporting', 'x'), path.join(AUDIT_ROOT, 'reports')), false);
  assert.equal(isPathInsideOrEqual(outDir, REPORTS_DIR), false);
  assert.equal(isPathInsideOrEqual(projectDir, projectDir), true);
  assert.equal(isPathInsideOrEqual(outDir, projectDir), false);
});

test('resolveWechatideCli：显式 > WECHATIDE_CLI > WECHATIDE_PATH > 默认长路径', () => {
  const foundAll = () => true;

  const explicit = resolveWechatideCli({
    explicit: 'C:\\custom\\wechatide.cmd',
    env: { WECHATIDE_CLI: 'C:\\env1\\wechatide.cmd', WECHATIDE_PATH: 'C:\\env2\\wechatide.cmd' },
    fileExists: foundAll,
  });
  assert.deepEqual(explicit, { cliPath: 'C:\\custom\\wechatide.cmd', source: 'explicit', found: true });

  const env1 = resolveWechatideCli({
    explicit: null,
    env: { WECHATIDE_CLI: 'C:\\env1\\wechatide.cmd', WECHATIDE_PATH: 'C:\\env2\\wechatide.cmd' },
    fileExists: foundAll,
  });
  assert.equal(env1.cliPath, 'C:\\env1\\wechatide.cmd');
  assert.equal(env1.source, 'env:WECHATIDE_CLI');

  const env2 = resolveWechatideCli({
    explicit: null,
    env: { WECHATIDE_PATH: 'C:\\env2\\wechatide.cmd' },
    fileExists: foundAll,
  });
  assert.equal(env2.cliPath, 'C:\\env2\\wechatide.cmd');
  assert.equal(env2.source, 'env:WECHATIDE_PATH');

  const fallback = resolveWechatideCli({ explicit: null, env: {}, fileExists: () => false });
  assert.equal(fallback.cliPath, DEFAULT_WECHATIDE_CLI);
  assert.equal(fallback.cliPath, 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\wechatide.cmd');
  assert.equal(fallback.source, 'default');
  assert.equal(fallback.found, false);

  const missingExplicit = resolveWechatideCli({ explicit: 'C:\\missing\\wechatide.cmd', env: {}, fileExists: () => false });
  assert.equal(missingExplicit.source, 'explicit');
  assert.equal(missingExplicit.cliPath, 'C:\\missing\\wechatide.cmd');
  assert.equal(missingExplicit.found, false);

  const blankEnv = resolveWechatideCli({
    explicit: '   ',
    env: { WECHATIDE_CLI: '   ', WECHATIDE_PATH: '  ' },
    fileExists: () => false,
  });
  assert.equal(blankEnv.source, 'default');
  assert.equal(blankEnv.cliPath, DEFAULT_WECHATIDE_CLI);
});

test('parseWechatideJson：BOM/前缀/空输出/坏输出均安全返回', () => {
  const bom = parseWechatideJson(jsonEnvelope('check_wechatide_status', { success: true, loginExpired: false }));
  assert.equal(bom.parseOk, true);
  assert.equal(bom.value.ok, true);
  assert.equal(bom.value.result.loginExpired, false);
  assert.equal(bom.prefix, null);

  const prefixed = parseWechatideJson(`[wechatide] skill-call: open\n${JSON.stringify({ ok: true, result: { success: true } })}\n`);
  assert.equal(prefixed.parseOk, true);
  assert.match(prefixed.prefix, /skill-call/);
  assert.equal(prefixed.value.result.success, true);

  const empty = parseWechatideJson('');
  assert.equal(empty.parseOk, false);
  assert.equal(empty.value, null);
  assert.equal(empty.error, 'empty-output');

  const garbage = parseWechatideJson('not json at all');
  assert.equal(garbage.parseOk, false);
  assert.equal(garbage.value, null);
  assert.equal(garbage.error, 'no-json-object');

  const broken = parseWechatideJson('{"ok": true,');
  assert.equal(broken.parseOk, false);
  assert.equal(broken.value, null);
  assert.equal(broken.error, 'unterminated-json-object');

  const malformed = parseWechatideJson('{ "ok": true, }');
  assert.equal(malformed.parseOk, false);
  assert.equal(malformed.value, null);
  assert.equal(typeof malformed.error, 'string');
});

test('parseConsoleLines：M404 行格式/分隔符/非 JSON 行/CRLF/grep -i 无行号输出', () => {
  const raw = [
    '1:["[info]","Wechat Lib:3.18.3, 2026.12.23 17:30:42"]',
    '2:["[warn]","HarmonyOS note"]',
    '--',
    '5:["[log]","[audit-wx-build] probe loadFont family=Arial"]',
    '9:["[error]","ReferenceError: foo is not defined"]',
    'TypeError: plain error line',
    '',
    '…',
  ].join('\r\n');
  const lines = parseConsoleLines(`\ufeff${raw}`);
  assert.equal(lines.length, 5);
  assert.deepEqual(lines.map((line) => line.line), [1, 2, 5, 9, null]);
  assert.deepEqual(lines.map((line) => line.level), ['info', 'warn', 'log', 'error', null]);
  assert.equal(lines[2].message, '[audit-wx-build] probe loadFont family=Arial');
  assert.equal(lines[2].jsonParsed, true);
  assert.equal(lines[4].message, 'TypeError: plain error line');
  assert.equal(lines[4].jsonParsed, false);
  assert.equal(lines[0].raw, '1:["[info]","Wechat Lib:3.18.3, 2026.12.23 17:30:42"]');

  // grep -i 命中行没有 N: 前缀（M446 diag 观察）
  const unnumbered = parseConsoleLines('["[log]","[audit-wx-engine] boot prewarm ok bootPrewarmMs=1"]');
  assert.equal(unnumbered.length, 1);
  assert.equal(unnumbered[0].line, null);
  assert.equal(unnumbered[0].level, 'log');
  assert.equal(unnumbered[0].jsonParsed, true);

  assert.deepEqual(parseConsoleLines(''), []);
  assert.deepEqual(parseConsoleLines('   \n--\n…\n'), []);
});

test('parseConsoleResult：字符串与真实 grep -i 数组形态（单命中/多命中扁平）统一归一化为 console 行', () => {
  const fromString = parseConsoleResult('1:["[info]","Wechat Lib:3.18.3"]');
  assert.equal(fromString.length, 1);
  assert.equal(fromString[0].line, 1);
  assert.equal(fromString[0].level, 'info');
  assert.equal(fromString[0].message, 'Wechat Lib:3.18.3');

  // 真实 wechatide 0.4.2 grep -i 命中：["[level]","message"] 数组（无行号）
  const fromArray = parseConsoleResult(['[log]', '[audit-wx-engine] boot prewarm ok bootPrewarmMs=1']);
  assert.equal(fromArray.length, 1);
  assert.deepEqual(
    { line: fromArray[0].line, level: fromArray[0].level, message: fromArray[0].message, jsonParsed: fromArray[0].jsonParsed },
    { line: null, level: 'log', message: '[audit-wx-engine] boot prewarm ok bootPrewarmMs=1', jsonParsed: true },
  );
  assert.equal(fromArray[0].raw, '["[log]","[audit-wx-engine] boot prewarm ok bootPrewarmMs=1"]');

  const multiArray = parseConsoleResult(['[error]', 'ReferenceError: foo', '[log]', 'TypeError: bar']);
  assert.equal(multiArray.length, 2);
  assert.deepEqual(multiArray.map((line) => [line.line, line.level, line.message]), [
    [null, 'error', 'ReferenceError: foo'],
    [null, 'log', 'TypeError: bar'],
  ]);

  // 不成对元素按普通 console 行解析（容忍 N: 前缀/JSON/纯文本）；非法形态返回 []
  const mixedArray = parseConsoleResult(['[log]', 'plain message', '4:["[warn]","numbered"]', 'bare line']);
  assert.deepEqual(mixedArray.map((line) => [line.line, line.level, line.message]), [
    [null, 'log', 'plain message'],
    [4, 'warn', 'numbered'],
    [null, null, 'bare line'],
  ]);
  assert.deepEqual(parseConsoleResult(['[log]', 42]), []);
  assert.deepEqual(parseConsoleResult([['[log]', 'nested']]), []);
  assert.deepEqual(parseConsoleResult({ result: 'x' }), []);
  assert.deepEqual(parseConsoleResult(null), []);
});

test('mergeLineLists：多 call 合并去重，grep -i 无行号行被带行号同消息行原位替换', () => {
  const numbered = parseConsoleLines('9:["[error]","ReferenceError: foo is not defined"]');
  const unnumbered = parseConsoleLines('["[error]","ReferenceError: foo is not defined"]');
  const mergedA = mergeLineLists(unnumbered, numbered);
  assert.equal(mergedA.length, 1);
  assert.equal(mergedA[0].line, 9);
  assert.equal(mergedA[0].raw, numbered[0].raw);
  const mergedB = mergeLineLists(numbered, unnumbered);
  assert.equal(mergedB.length, 1);
  assert.equal(mergedB[0].line, 9);
  const dup = mergeLineLists(numbered, numbered);
  assert.equal(dup.length, 1);

  const other = parseConsoleLines('10:["[log]","TypeError: plain error line"]');
  const mergedC = mergeLineLists(unnumbered, other);
  assert.equal(mergedC.length, 2);
  assert.equal(mergedC[0].message, 'ReferenceError: foo is not defined');
  assert.equal(mergedC[1].line, 10);

  // 同一消息在不同行号时保留两条带行号记录；同一行号去重
  const multi = mergeLineLists(
    parseConsoleLines('3:["[log]","repeat"]'),
    parseConsoleLines('4:["[log]","repeat"]'),
    parseConsoleLines('3:["[log]","repeat"]'),
  );
  assert.deepEqual(multi.map((line) => line.line), [3, 4]);

  // grep -i 数组归一化出的无行号行同样被带行号同消息行原位替换
  const arrayUnnumbered = parseConsoleResult(['[error]', 'ReferenceError: foo is not defined']);
  const mergedD = mergeLineLists(arrayUnnumbered, numbered);
  assert.equal(mergedD.length, 1);
  assert.equal(mergedD[0].line, 9);
  assert.equal(mergedD[0].raw, numbered[0].raw);
});

test('字面量 grep 命令：只用独立 -n / -i + 字面量 substring，禁止 -E/-iE/-in/|/多 -e', () => {
  assert.equal(assertLiteralTerm('audit-wx-build', '--filter'), 'audit-wx-build');
  assert.throws(() => assertLiteralTerm('', '--filter'), /不能为空/);
  assert.throws(() => assertLiteralTerm('a|b', '--filter'), /不得包含 \|/);
  assert.throws(() => assertLiteralTerm('-E', '--filter'), /不得以 - 开头/);
  assert.throws(() => assertLiteralTerm('a\nb', '--filter'), /控制字符/);
  assert.throws(() => assertLiteralTerm('a\'b"c', '--filter'), /同时包含单引号与双引号/);

  assert.equal(buildLiteralGrepCommand('audit-wx-build', { lineNumbers: true }), 'grep -n audit-wx-build');
  assert.equal(buildLiteralGrepCommand('error', { ignoreCase: true }), 'grep -i error');
  assert.equal(buildErrorLevelCommand(), 'grep -n [error]');
  assert.equal(buildLiteralGrepCommand(ERROR_LEVEL_LITERAL, { lineNumbers: true }), 'grep -n [error]');
  assert.equal(buildLiteralGrepCommand('[custom] a+b', { lineNumbers: true }), "grep -n '[custom] a+b'");
  assert.equal(buildLiteralGrepCommand("a'b", { lineNumbers: true }), 'grep -n "a\'b"');
  assert.equal(buildLiteralGrepCommand('a"b', { lineNumbers: true }), "grep -n 'a\"b'");
  assert.throws(() => buildLiteralGrepCommand('a\'b"c', { lineNumbers: true }), /同时包含单引号与双引号/);
  assert.throws(() => buildLiteralGrepCommand('a|b', { lineNumbers: true }), /不得包含 \|/);

  assert.deepEqual(buildConsoleAuditCommands(DEFAULT_FILTERS), [
    'grep -n audit-wx-build',
    'grep -n audit-wx-engine',
  ]);
  assert.deepEqual(buildConsoleAuditCommands(['[custom] a+b']), ["grep -n '[custom] a+b'"]);
  assert.deepEqual(buildConsoleAuditCommands([]), buildConsoleAuditCommands(DEFAULT_FILTERS));
  assert.throws(() => buildConsoleAuditCommands(['a|b']), /不得包含 \|/);

  assert.deepEqual(buildErrorCommands(DEFAULT_ERROR_PATTERN), [
    'grep -i error',
    'grep -i exception',
    'grep -i TypeError',
    'grep -i ReferenceError',
    'grep -i Uncaught',
    'grep -i RET_NOT_EXISTS',
    'grep -i warm-manifest',
    "grep -i 'only support file type'",
  ]);
  assert.deepEqual(buildErrorCommands('error|exception'), ['grep -i error', 'grep -i exception']);
  assert.deepEqual(buildErrorCommands(['error', 'boom|kaboom']), ['grep -i error', 'grep -i boom', 'grep -i kaboom']);
  assert.deepEqual(buildErrorCommands(''), buildErrorCommands(DEFAULT_ERROR_PATTERN));
  assert.deepEqual(parseErrorTerms(' error | boom | error '), ['error', 'boom']);
  assert.deepEqual(parseErrorTerms(''), [...DEFAULT_ERROR_TERMS]);
  assert.throws(() => buildErrorCommands('error|-E'), /不得以 - 开头/);

  // 所有 builder 产物都必须通过真实语义 fake 解析器的合法性检查（无 -E / 组合 flag / 管道 / 多 -e）
  for (const command of [
    ...buildConsoleAuditCommands(DEFAULT_FILTERS),
    ...buildConsoleAuditCommands(['[custom] a+b', "a'b"]),
    ...buildErrorCommands(DEFAULT_ERROR_PATTERN),
    ...buildErrorCommands('boom|kaboom'),
    buildErrorLevelCommand(),
    buildLiteralGrepCommand('.', { lineNumbers: true }),
    buildLiteralGrepCommand('wasm', { lineNumbers: true }),
    buildLiteralGrepCommand('loadFont', { lineNumbers: true }),
  ]) {
    const parsed = parseRealConsoleGrep(command);
    assert.equal(parsed.valid, true, `${command} should be a literal grep command (${parsed.reason})`);
    assert.equal(command.includes('|'), false);
    assert.equal(/-(?:E|iE|nE|in|e)(?:\s|$)/.test(command), false);
  }

  const steps = buildProbeSteps({ projectDir: 'D:\\proj dir', outDir: 'D:\\out dir' });
  assert.deepEqual(steps.map((step) => step.id), STEP_IDS);
  assert.deepEqual(steps.map((step) => step.tool), [
    'check_wechatide_status',
    'project_list',
    'open_project_window',
    'simulator_refresh',
    'get_simulator_console',
    'get_simulator_console',
    'get_simulator_console',
    'get_simulator_console',
    'get_simulator_console',
    'simulator_screenshot',
    'close_project_window',
    'project_list',
    'check_wechatide_status',
  ]);
  const openStep = steps.find((step) => step.id === '03-open');
  assert.equal(openStep.readinessPhase, 'open');
  assert.equal(openStep.readinessBudgetMs, 8000);
  assert.equal(openStep.waitAfterMs, 0);
  const refreshStep = steps.find((step) => step.id === '04-refresh');
  assert.equal(refreshStep.readinessPhase, 'refresh');
  assert.equal(refreshStep.readinessBudgetMs, 60000);
  assert.equal(refreshStep.waitAfterMs, 0);
  assert.equal(steps.find((step) => step.id === '11-close').waitAfterMs, 2000);

  const auditStep = steps.find((step) => step.id === '06-console-audit');
  assert.deepEqual(auditStep.consoleSpecs.map((spec) => spec.command), ['grep -n audit-wx-build', 'grep -n audit-wx-engine']);
  const errorStep = steps.find((step) => step.id === '07-console-error');
  assert.deepEqual(errorStep.consoleSpecs.map((spec) => spec.command), [
    ...buildErrorCommands(DEFAULT_ERROR_PATTERN),
    'grep -n [error]',
  ]);
  assert.deepEqual(steps.find((step) => step.id === '05-console-all').consoleSpecs.map((spec) => spec.command), ['grep -n .']);
  assert.deepEqual(steps.find((step) => step.id === '08-console-wasm').consoleSpecs.map((spec) => spec.command), ['grep -n wasm']);
  assert.deepEqual(steps.find((step) => step.id === '09-console-loadfont').consoleSpecs.map((spec) => spec.command), ['grep -n loadFont']);
  for (const step of steps) {
    for (const spec of step.consoleSpecs || []) {
      assert.equal(parseRealConsoleGrep(spec.command).valid, true, `step ${step.id} 生成非法命令：${spec.command}`);
    }
  }
  const screenshotStep = steps.find((step) => step.id === '10-screenshot');
  assert.deepEqual(screenshotStep.args.slice(-6), ['--path', path.join('D:\\out dir', 'simulator.png'), '--wait', '2', '--optimize', 'false']);
});

test('deriveProbeSignals：关键行/双 wasm 实例化/loadFont/boot prewarm 解析与正向证据门控', () => {
  const lines = parseConsoleLines(numberedConsoleText(FULL_CONSOLE_ENTRIES));
  const signals = deriveProbeSignals(lines, []);
  assert.equal(signals.flags.hasAuditWxBuild, true);
  assert.equal(signals.flags.hasAuditWxEngine, true);
  assert.equal(signals.flags.hasProbeWasm, true);
  assert.equal(signals.flags.hasWasmInstantiate, true);
  assert.equal(signals.flags.hasProbeLoadFont, true);
  assert.equal(signals.flags.hasLoadFontSkipped, false);
  assert.equal(signals.flags.hasWasmSkipped, false);
  assert.equal(signals.flags.hasBootPrewarm, true);
  assert.equal(signals.flags.hasMountLine, false);
  assert.equal(signals.flags.hasConsoleError, false);
  assert.equal(signals.flags.hasPositiveEvidence, true);
  assert.equal(signals.flags.hasRequiredPositiveEvidence, true);
  assert.equal(signals.keyLines.auditWxBuild.length, 6);
  assert.equal(signals.keyLines.auditWxEngine.length, 1);
  assert.equal(signals.probeEvidence.wasmInstantiations.length, 2);
  assert.equal(signals.probeEvidence.wasmInstantiations[0].file, 'audit_layout_kernel.wasm');
  assert.equal(signals.probeEvidence.wasmInstantiations[0].exportCount, 23);
  assert.ok(signals.probeEvidence.wasmInstantiations[0].exports.includes('audit_step'));
  assert.ok(signals.probeEvidence.wasmInstantiations[0].exports.includes('__heap_base'));
  assert.equal(signals.probeEvidence.wasmInstantiations[1].file, 'audit_font_shaper.wasm');
  assert.equal(signals.probeEvidence.wasmInstantiations[1].exportCount, 17);
  assert.ok(signals.probeEvidence.wasmInstantiations[1].exports.includes('fs_check_shaping'));
  assert.deepEqual(signals.probeEvidence.loadFontFamilies, ['Arial']);
  assert.equal(signals.probeEvidence.bootPrewarmMs, 171.6);
  assert.deepEqual(signals.probeEvidence.mountLines, []);
  assert.equal(signals.positiveEvidence.ok, true);
  assert.equal(signals.positiveEvidence.hasAny, true);
  assert.deepEqual(signals.positiveEvidence.missing, []);
  assert.deepEqual(signals.positiveEvidence.required, [...REQUIRED_POSITIVE_FLAGS]);
  assert.deepEqual(signals.positiveEvidence.present, [...REQUIRED_POSITIVE_FLAGS]);

  const skipped = deriveProbeSignals(parseConsoleLines([
    '3:["[log]","[audit-wx-build] probe wasm skipped"]',
    '4:["[log]","[audit-wx-build] probe loadFont skipped: no font asset in package"]',
    '5:["[log]","[audit-wx-engine] boot prewarm failed"]',
  ].join('\n')), []);
  assert.equal(skipped.flags.hasProbeWasm, false);
  assert.equal(skipped.flags.hasWasmInstantiate, false);
  assert.equal(skipped.flags.hasWasmSkipped, true);
  assert.equal(skipped.flags.hasProbeLoadFont, false);
  assert.equal(skipped.flags.hasLoadFontSkipped, true);
  assert.equal(skipped.flags.hasBootPrewarm, false);
  assert.equal(skipped.flags.hasMountLine, false);
  assert.equal(skipped.flags.hasPositiveEvidence, false);
  assert.equal(skipped.flags.hasRequiredPositiveEvidence, false);
  assert.equal(skipped.positiveEvidence.ok, false);
  assert.equal(skipped.positiveEvidence.hasAny, false);
  assert.equal(skipped.flags.hasAuditWxBuild, true);
  assert.equal(skipped.flags.hasAuditWxEngine, true);
  assert.deepEqual(skipped.positiveEvidence.missing, [
    'hasProbeWasm',
    'hasWasmInstantiate',
    'hasProbeLoadFont',
    'hasBootPrewarm',
  ]);
  assert.equal(skipped.keyLines.auditWxBuild.length, 2);
  assert.equal(skipped.keyLines.auditWxEngine.length, 1);
  assert.deepEqual(skipped.probeEvidence.wasmInstantiations, []);
  assert.deepEqual(skipped.probeEvidence.loadFontFamilies, []);
  assert.equal(skipped.probeEvidence.bootPrewarmMs, null);

  const invalid = deriveProbeSignals(parseConsoleLines([
    '3:["[log]","[audit-wx-build] probe wasm invalid: only support file type"]',
    '4:["[log]","[audit-wx-build] probe loadFont invalid: Arial"]',
    '5:["[log]","[audit-wx-engine] boot prewarm failed bootPrewarmMs=0"]',
  ].join('\n')), []);
  assert.equal(invalid.flags.hasProbeWasm, false);
  assert.equal(invalid.flags.hasWasmInstantiate, false);
  assert.equal(invalid.flags.hasProbeLoadFont, false);
  assert.equal(invalid.flags.hasBootPrewarm, false);
  assert.deepEqual(invalid.probeEvidence.loadFontFamilies, []);

  const empty = deriveProbeSignals([], []);
  assert.equal(Object.values(empty.flags).every((value) => value === false), true);
  assert.deepEqual(empty.probeEvidence.negativeSignals, []);
  assert.equal(empty.positiveEvidence.ok, false);
  assert.equal(empty.positiveEvidence.hasAny, false);
  assert.equal(deriveProbeSignals(lines, [{ message: 'err' }]).flags.hasConsoleError, true);

  // evaluatePositiveEvidence：默认 fail-closed；部分正向证据 hasAny=true 但 ok=false
  const none = evaluatePositiveEvidence({});
  assert.equal(none.ok, false);
  assert.equal(none.hasAny, false);
  assert.deepEqual(none.missing, [...REQUIRED_POSITIVE_FLAGS]);
  const partial = evaluatePositiveEvidence({ hasAuditWxBuild: true, hasProbeLoadFont: true });
  assert.equal(partial.ok, false);
  assert.equal(partial.hasAny, true);
  assert.deepEqual(partial.missing, ['hasAuditWxEngine', 'hasProbeWasm', 'hasWasmInstantiate', 'hasBootPrewarm']);
  const onlyAudit = evaluatePositiveEvidence({ hasAuditWxBuild: true, hasAuditWxEngine: true });
  assert.equal(onlyAudit.hasAny, false);
  assert.equal(CORE_POSITIVE_FLAGS.every((name) => typeof name === 'string'), true);
});

test('deriveProbeSignals：build-wx.mjs/M431 真实负向措辞不算正向证据，负向 flag 与 negativeSignals 显式记录', () => {
  const negative = deriveProbeSignals(parseConsoleLines([
    '3:["[log]","[audit-wx-build] probe wasm unavailable: no instantiate host"]',
    '4:["[log]","[audit-wx-build] probe wasm instantiate failed: audit_font_shaper.wasm CompileError: boom"]',
    '5:["[log]","[audit-wx-build] probe wasm error: TypeError: instantiate boom"]',
    '6:["[log]","[audit-wx-build] probe loadFont unavailable"]',
    '7:["[log]","[audit-wx-build] probe loadFont family=null"]',
    '8:["[log]","[audit-wx-build] probe loadFont error: loadFont is not a function"]',
    '9:["[log]","[audit-wx-engine] mount failed game=null code=MOUNT_FAILED stage=kernelMount message=\\"boom\\""]',
  ].join('\n')), []);

  assert.equal(negative.flags.hasProbeWasm, false);
  assert.equal(negative.flags.hasWasmInstantiate, false);
  assert.equal(negative.flags.hasProbeLoadFont, false);
  assert.equal(negative.flags.hasBootPrewarm, false);
  assert.equal(negative.flags.hasMountLine, false);
  assert.equal(negative.flags.hasWasmUnavailable, true);
  assert.equal(negative.flags.hasWasmInstantiateFailed, true);
  assert.equal(negative.flags.hasWasmError, true);
  assert.equal(negative.flags.hasLoadFontUnavailable, true);
  assert.equal(negative.flags.hasLoadFontNull, true);
  assert.equal(negative.flags.hasLoadFontError, true);
  assert.equal(negative.flags.hasMountFailed, true);
  assert.equal(negative.flags.hasNegativeProbeSignal, true);
  assert.equal(negative.flags.hasPositiveEvidence, false);
  assert.equal(negative.flags.hasRequiredPositiveEvidence, false);
  assert.equal(negative.positiveEvidence.ok, false);
  assert.equal(negative.positiveEvidence.hasAny, false);
  assert.deepEqual(negative.probeEvidence.wasmInstantiations, []);
  assert.deepEqual(negative.probeEvidence.loadFontFamilies, []);
  assert.deepEqual(negative.probeEvidence.mountLines, []);
  assert.equal(negative.probeEvidence.bootPrewarmMs, null);
  assert.deepEqual(negative.probeEvidence.negativeSignals, [
    'hasWasmUnavailable',
    'hasWasmInstantiateFailed',
    'hasWasmError',
    'hasLoadFontUnavailable',
    'hasLoadFontError',
    'hasLoadFontNull',
    'hasMountFailed',
  ]);
  // 关键行仍被收集供人工阅读，但不构成正向探针证据。
  assert.equal(negative.keyLines.auditWxBuild.length, 6);
  assert.equal(negative.keyLines.auditWxEngine.length, 1);

  // 单条错配：family=null 绝不进入 loadFontFamilies / hasProbeLoadFont。
  const nullOnly = deriveProbeSignals(parseConsoleLines('7:["[log]","[audit-wx-build] probe loadFont family=null"]'), []);
  assert.equal(nullOnly.flags.hasProbeLoadFont, false);
  assert.equal(nullOnly.flags.hasLoadFontNull, true);
  assert.deepEqual(nullOnly.probeEvidence.loadFontFamilies, []);

  // mount failed 不计入 mountLines，成功形状 mount game=... 才计入。
  const mountMixed = deriveProbeSignals(parseConsoleLines([
    '9:["[log]","[audit-wx-engine] mount failed game=boxhead code=MOUNT_FAILED stage=kernelMount message=\\"boom\\""]',
    '10:["[log]","[audit-wx-engine] mount game=boxhead syncMs=4.2"]',
  ].join('\n')), []);
  assert.equal(mountMixed.flags.hasMountFailed, true);
  assert.equal(mountMixed.flags.hasMountLine, true);
  assert.equal(mountMixed.probeEvidence.mountLines.length, 1);
  assert.equal(mountMixed.probeEvidence.mountLines[0].message, '[audit-wx-engine] mount game=boxhead syncMs=4.2');

  const mountFailedOnly = deriveProbeSignals(parseConsoleLines(
    '9:["[log]","[audit-wx-engine] mount failed game=null code=MOUNT_FAILED stage=null message=\\"boom\\""]',
  ), []);
  assert.equal(mountFailedOnly.flags.hasMountFailed, true);
  assert.equal(mountFailedOnly.flags.hasMountLine, false);
  assert.deepEqual(mountFailedOnly.probeEvidence.mountLines, []);
});

test('validateStepResult：逐工具 fail-closed 条件', () => {
  const okParsed = (result) => ({ parseOk: true, value: { ok: true, tool: 'x', result }, error: null });
  const statusStep = { tool: 'check_wechatide_status' };
  assert.equal(validateStepResult(statusStep, { exitCode: 0, error: null }, okParsed({ success: true, loginExpired: false, versionRelation: 'equal' })), null);
  assert.equal(validateStepResult(statusStep, { exitCode: 0, error: null }, okParsed({ success: true, loginExpired: true, versionRelation: 'equal' })), 'wechatide-login-expired');
  assert.equal(validateStepResult(statusStep, { exitCode: 0, error: null }, okParsed({ success: true, versionRelation: 'equal' })), 'status-login-state-unknown');
  assert.equal(validateStepResult(statusStep, { exitCode: 0, error: null }, okParsed({ success: false, loginExpired: false, versionRelation: 'equal' })), 'wechatide-result-unsuccessful');
  assert.equal(validateStepResult(statusStep, { exitCode: 0, error: null }, okParsed({ success: true, loginExpired: false })), 'wechatide-version-relation-missing');
  assert.equal(validateStepResult(statusStep, { exitCode: 0, error: null }, okParsed({ success: true, loginExpired: false, versionRelation: '' })), 'wechatide-version-relation-missing');
  assert.equal(validateStepResult(statusStep, { exitCode: 0, error: null }, okParsed({ success: true, loginExpired: false, versionRelation: 'newer' })), 'wechatide-version-relation-not-equal: newer');
  assert.equal(validateStepResult(statusStep, { exitCode: 0, error: null }, okParsed({ success: true, loginExpired: false, versionRelation: 'older' })), 'wechatide-version-relation-not-equal: older');
  assert.equal(validateStepResult(statusStep, { exitCode: 0, error: null }, okParsed('not-an-object')), 'status-result-not-object');
  assert.equal(validateStepResult(statusStep, { exitCode: 1, error: null }, okParsed({ success: true, loginExpired: false, versionRelation: 'equal' })), 'exit-code-1');
  assert.equal(validateStepResult(statusStep, { exitCode: null, error: 'spawn EINVAL' }, { parseOk: false, error: 'empty-output' }), 'runner-error: spawn EINVAL');
  assert.equal(validateStepResult(statusStep, { exitCode: 0, error: null }, { parseOk: false, error: 'empty-output' }), 'json-parse-failed: empty-output');
  assert.equal(validateStepResult(statusStep, { exitCode: 0, error: null }, { parseOk: true, value: { ok: false, result: {} }, error: null }), 'envelope-ok-false');

  const consoleStep = { tool: 'get_simulator_console' };
  assert.equal(validateStepResult(consoleStep, { exitCode: 0, error: null }, okParsed('')), null);
  assert.equal(validateStepResult(consoleStep, { exitCode: 0, error: null }, okParsed(['[log]', 'msg'])), null);
  assert.equal(validateStepResult(consoleStep, { exitCode: 0, error: null }, okParsed([])), null);
  assert.equal(validateStepResult(consoleStep, { exitCode: 0, error: null }, okParsed({ not: 'string' })), 'console-result-not-string');
  assert.equal(validateStepResult(consoleStep, { exitCode: 0, error: null }, okParsed(null)), 'console-result-not-string');
  assert.equal(validateStepResult(consoleStep, { exitCode: 0, error: null }, okParsed(['[log]', 42])), 'console-result-array-non-string');
  assert.equal(validateStepResult(consoleStep, { exitCode: 0, error: null }, okParsed([['[log]', 'msg']])), 'console-result-array-non-string');

  for (const tool of ['open_project_window', 'simulator_refresh', 'simulator_screenshot', 'close_project_window']) {
    const step = { tool };
    assert.equal(validateStepResult(step, { exitCode: 0, error: null }, okParsed({ success: true })), null);
    assert.equal(validateStepResult(step, { exitCode: 0, error: null }, okParsed({ success: false })), 'wechatide-result-not-successful');
    assert.equal(validateStepResult(step, { exitCode: 0, error: null }, okParsed({})), 'wechatide-result-not-successful');
    assert.equal(validateStepResult(step, { exitCode: 0, error: null }, okParsed('x')), 'wechatide-result-not-successful');
  }
  assert.equal(validateStepResult({ tool: 'project_list' }, { exitCode: 0, error: null }, okParsed({ success: true, count: 1 })), null);
  assert.equal(validateStepResult({ tool: 'project_list' }, { exitCode: 0, error: null }, okParsed({ success: false })), 'wechatide-result-unsuccessful');
});

test('fake runner 真实 grep 语义：-E/-iE/-in/管道/多 -e 返回空并记账；合法字面量命中，grep -i 命中返回真实 JSON 数组', async () => {
  const fake = makeFakeRunner();
  const consoleCall = (command) => fake.runner({
    id: 'diag',
    tool: 'get_simulator_console',
    args: ['-c', 'dsh', 'get_simulator_console', '--project', 'P', '--command', command],
    timeoutMs: 1000,
  });
  const resultOf = async (command) => {
    const res = await consoleCall(command);
    return parseWechatideJson(res.stdout).value.result;
  };

  // 旧 M436 脚本的非法形态（Bug 2/3 根因）在真实语义下全部恒空
  assert.equal(await resultOf("grep -nE 'audit-wx-build|audit-wx-engine'"), '');
  assert.equal(await resultOf('grep -nE audit-wx-build'), '');
  assert.equal(await resultOf("grep -iE 'boot'"), '');
  assert.equal(await resultOf("grep -iE 'error|exception'"), '');
  assert.equal(await resultOf('grep -in boot'), '');
  assert.equal(await resultOf("grep -n 'audit-wx-build|audit-wx-engine'"), '');
  assert.equal(await resultOf('grep -n audit-wx-build|audit-wx-engine'), '');
  assert.equal(await resultOf('grep -n -e audit-wx-build -e audit-wx-engine'), '');
  assert.equal(fake.invalidCommands.length, 8);
  assert.equal(fake.invalidCommands.every((item) => item.reason.startsWith('unsupported-')), true);

  // 合法字面量命令真实命中
  const buildLines = parseConsoleLines(await resultOf('grep -n audit-wx-build'));
  assert.equal(buildLines.length, 6);
  assert.deepEqual(buildLines.map((line) => line.line), [4, 5, 6, 7, 8, 9]);
  assert.equal(buildLines[0].message, '[audit-wx-build] subpackage loaded: audit-smoke');
  assert.equal(buildLines[1].message, '[audit-wx-build] air1 sections=2 bytes=168 pool=ok poolCount=1 name=audit-smoke');
  const engineLines = parseConsoleLines(await resultOf('grep -n audit-wx-engine'));
  assert.equal(engineLines.length, 1);
  assert.equal(engineLines[0].line, 3);

  // 字面量点 `.`：省略不含点的 4-6 行（复现 M446 run2 的 grep -n . 行为）
  const dotLines = parseConsoleLines(await resultOf('grep -n .'));
  assert.deepEqual(dotLines.map((line) => line.line), [1, 2, 3, 7, 8, 9]);

  // grep -i 命中返回真实 CLI 形态：无行号 JSON 数组 ["[level]","message"]（非字符串）；真无匹配时为空字符串
  const bootRaw = await resultOf('grep -i boot');
  assert.equal(typeof bootRaw === 'string', false);
  assert.deepEqual(bootRaw, ['[log]', FULL_CONSOLE_ENTRIES[2].message]);
  const bootLines = parseConsoleResult(bootRaw);
  assert.equal(bootLines.length, 1);
  assert.equal(bootLines[0].line, null);
  assert.equal(bootLines[0].level, 'log');
  assert.match(bootLines[0].message, /boot prewarm ok/);
  // 多命中：扁平成对数组，逐对归一化后仍无行号
  const buildICase = await resultOf('grep -i audit-wx-build');
  assert.equal(Array.isArray(buildICase), true);
  assert.equal(buildICase.length, 12);
  assert.equal(buildICase[0], '[log]');
  const buildICaseLines = parseConsoleResult(buildICase);
  assert.equal(buildICaseLines.length, 6);
  assert.equal(buildICaseLines.every((line) => line.line === null && line.level === 'log'), true);
  assert.deepEqual(buildICaseLines.map((line) => line.message), FULL_CONSOLE_ENTRIES.slice(3).map((entry) => entry.message));
  assert.equal(await resultOf('grep -i error'), '');
  assert.equal(await resultOf('grep -n [error]'), '');
  assert.equal(fake.invalidCommands.length, 8);
});

test('runWxL3EngineProbe：fake runner 成功路径固定顺序、字面量命令、原始输出落盘与 summary 解析', async (t) => {
  const { root, projectDir, outDir } = setupFixture(t);
  const cliPath = makeFakeCli(t, root);
  const fake = makeFakeRunner();
  const result = await runWxL3EngineProbe({
    projectDir,
    outDir,
    wechatideCli: cliPath,
    runner: fake.runner,
    now: () => '2026-12-26T02:00:00.000Z',
    sleep: async (ms) => { throw new Error(`sleep should not be called: ${ms}`); },
    openWaitMs: 8000,
    refreshWaitMs: 60000,
    closeWaitMs: 0,
  });

  assert.equal(result.ok, true);
  assert.equal(result.exitCode, EXIT_OK);
  assert.equal(result.status, 'ok');
  assert.equal(result.summaryPath, path.join(outDir, 'summary.json'));
  assert.equal(fake.invalidCommands.length, 0);
  assertAllConsoleCallsUseLiteralGrep(fake.calls);

  const auditCommands = ['grep -n audit-wx-build', 'grep -n audit-wx-engine'];
  const errorCommands = [...buildErrorCommands(DEFAULT_ERROR_PATTERN), 'grep -n [error]'];
  const expectedCalls = [
    ['01-status', null],
    ['02-projects-before', null],
    ['03-open', null],
    ['03-open-ready', auditCommands[0]],
    ['03-open-ready', auditCommands[1]],
    ['04-refresh', null],
    ['04-refresh-ready', auditCommands[0]],
    ['04-refresh-ready', auditCommands[1]],
    ['05-console-all', 'grep -n .'],
    ['06-console-audit', auditCommands[0]],
    ['06-console-audit', auditCommands[1]],
    ...errorCommands.map((command) => ['07-console-error', command]),
    ['08-console-wasm', 'grep -n wasm'],
    ['09-console-loadfont', 'grep -n loadFont'],
    ['10-screenshot', null],
    ['11-close', null],
    ['12-projects-after', null],
    ['13-status-after', null],
  ];
  assert.deepEqual(fake.calls.map((call) => call.id), expectedCalls.map(([id]) => id));
  assert.deepEqual(fake.calls.map((call) => call.command ?? null), expectedCalls.map(([, command]) => command));
  assert.equal(fake.calls.every((call) => call.file === cliPath), true);
  assert.equal(fake.calls.every((call) => call.timeoutMs === 120000), true);
  assert.deepEqual(fake.calls.find((call) => call.id === '01-status').args, ['-c', 'dsh', 'check_wechatide_status', '--skill-version', '0.4.2']);
  assert.deepEqual(fake.calls.find((call) => call.id === '02-projects-before').args, ['-c', 'dsh', 'project_list', '--scope', 'all']);
  assert.deepEqual(fake.calls.find((call) => call.id === '03-open').args, ['-c', 'dsh', 'open_project_window', '--project', projectDir, '--window-mode', 'liteMode']);
  assert.deepEqual(fake.calls.find((call) => call.id === '04-refresh').args, ['-c', 'dsh', 'simulator_refresh', '--project', projectDir]);
  assert.deepEqual(fake.calls.find((call) => call.id === '05-console-all').args, ['-c', 'dsh', 'get_simulator_console', '--project', projectDir, '--command', 'grep -n .']);
  assert.deepEqual(fake.calls.find((call) => call.id === '10-screenshot').args, ['-c', 'dsh', 'simulator_screenshot', '--project', projectDir, '--path', path.join(outDir, 'simulator.png'), '--wait', '2', '--optimize', 'false']);
  assert.deepEqual(fake.calls.find((call) => call.id === '11-close').args, ['-c', 'dsh', 'close_project_window', '--project', projectDir]);
  assert.deepEqual(fake.calls.find((call) => call.id === '13-status-after').args, ['-c', 'dsh', 'check_wechatide_status', '--skill-version', '0.4.2']);

  // 原始输出逐字节落盘（保留 BOM）；project 目录不被写入。
  const statusRaw = fs.readFileSync(path.join(outDir, '01-status.out'), 'utf8');
  assert.equal(statusRaw.charCodeAt(0), 0xfeff);
  assert.equal(statusRaw, jsonEnvelope('check_wechatide_status', { ...STATUS_OK_RESULT }));
  assert.equal(fs.readFileSync(path.join(outDir, '01-status.err'), 'utf8'), '');
  const files = fs.readdirSync(outDir).sort();
  assert.equal(files.length, fake.calls.length * 2 + 2);
  for (const id of STEP_IDS) {
    if (['05-console-all', '08-console-wasm', '09-console-loadfont'].includes(id)) {
      assert.ok(files.includes(`${id}.out`), `缺少 ${id}.out`);
      assert.ok(files.includes(`${id}.err`), `缺少 ${id}.err`);
    }
  }
  for (const file of [
    '03-open.out', '03-open.err', '04-refresh.out', '04-refresh.err',
    '03-open-ready-1-1.out', '03-open-ready-1-2.out',
    '04-refresh-ready-1-1.out', '04-refresh-ready-1-2.out',
    '06-console-audit-1.out', '06-console-audit-1.err', '06-console-audit-2.out', '06-console-audit-2.err',
    '07-console-error-1.out', `07-console-error-${errorCommands.length}.out`,
    '05-console-all.out', '08-console-wasm.out', '09-console-loadfont.out',
    '10-screenshot.out', '11-close.out', '12-projects-after.out', '13-status-after.out',
    'simulator.png', 'summary.json',
  ]) {
    assert.ok(files.includes(file), `缺少 ${file}`);
  }
  assert.deepEqual(fs.readdirSync(projectDir), []);

  const summary = result.summary;
  const onDisk = JSON.parse(fs.readFileSync(result.summaryPath, 'utf8'));
  assert.deepEqual(onDisk, summary);
  assert.equal(summary.schema, SUMMARY_SCHEMA);
  assert.equal(summary.tool, 'wx-l3-engine-probe');
  assert.equal(summary.generatedAt, '2026-12-26T02:00:00.000Z');
  assert.equal(summary.ok, true);
  assert.equal(summary.status, 'ok');
  assert.equal(summary.exitCode, 0);
  assert.equal(summary.evidenceTag, EVIDENCE_TAG);
  assert.equal(summary.evidenceTag, '[证据层级: L3-模拟器]');
  assert.equal(summary.layerTag, LAYER_TAG);
  assert.equal(summary.layerTag, '[L3-模拟器]');
  assert.equal(summary.evidenceLayer, EVIDENCE_LAYER);
  assert.equal(summary.realDeviceVerified, false);
  assert.equal(summary.cli.found, true);
  assert.equal(summary.cli.source, 'explicit');
  assert.equal(summary.wechatideClient, 'dsh');
  assert.equal(summary.environment.wechatLib, '3.18.3, 2026.12.23 17:30:42');
  assert.equal(summary.limitations.length, 2);
  assert.equal(summary.limitations.every((item) => typeof item === 'string' && item.length > 0), true);
  assert.deepEqual(summary.filters, [...DEFAULT_FILTERS]);
  assert.equal(summary.errorPattern, DEFAULT_ERROR_PATTERN);
  assert.deepEqual(summary.errorTerms, [...DEFAULT_ERROR_TERMS]);
  assert.equal(summary.steps.length, STEP_IDS.length);
  assert.equal(summary.steps.every((step) => step.ok === true && step.failure === null && step.exitCode === 0), true);
  assert.equal(summary.steps.find((step) => step.id === '06-console-audit').commands.length, 2);
  assert.deepEqual(
    summary.steps.find((step) => step.id === '06-console-audit').commands.map((item) => item.command),
    auditCommands,
  );
  assert.equal(summary.steps.find((step) => step.id === '07-console-error').commands.length, errorCommands.length);
  assert.deepEqual(
    summary.steps.find((step) => step.id === '07-console-error').commands.map((item) => item.command),
    errorCommands,
  );

  assert.equal(summary.keyLines.auditWxBuild.length, 6);
  assert.equal(summary.keyLines.auditWxEngine.length, 1);
  assert.deepEqual(summary.keyLines.auditWxBuild.map((line) => line.line), [4, 5, 6, 7, 8, 9]);
  const buildMessages = summary.keyLines.auditWxBuild.map((line) => line.message);
  assert.ok(buildMessages.includes('[audit-wx-build] subpackage loaded: audit-smoke'));
  assert.ok(buildMessages.includes('[audit-wx-build] air1 sections=2 bytes=168 pool=ok poolCount=1 name=audit-smoke'));
  assert.ok(buildMessages.some((message) => message.includes('probe wasm instantiate ok: audit_layout_kernel.wasm')));
  assert.ok(buildMessages.some((message) => message.includes('probe wasm instantiate ok: audit_font_shaper.wasm')));
  assert.equal(summary.keyLines.auditWxEngine[0].message.startsWith('[audit-wx-engine] boot prewarm ok'), true);
  assert.equal(summary.errorLines.length, 0);
  assert.equal(summary.flags.hasAuditWxBuild, true);
  assert.equal(summary.flags.hasAuditWxEngine, true);
  assert.equal(summary.flags.hasProbeWasm, true);
  assert.equal(summary.flags.hasWasmInstantiate, true);
  assert.equal(summary.flags.hasProbeLoadFont, true);
  assert.equal(summary.flags.hasBootPrewarm, true);
  assert.equal(summary.flags.hasMountLine, false);
  assert.equal(summary.flags.hasLoadFontSkipped, false);
  assert.equal(summary.flags.hasWasmSkipped, false);
  assert.equal(summary.flags.hasWasmUnavailable, false);
  assert.equal(summary.flags.hasWasmError, false);
  assert.equal(summary.flags.hasWasmInstantiateFailed, false);
  assert.equal(summary.flags.hasLoadFontUnavailable, false);
  assert.equal(summary.flags.hasLoadFontError, false);
  assert.equal(summary.flags.hasLoadFontNull, false);
  assert.equal(summary.flags.hasMountFailed, false);
  assert.equal(summary.flags.hasNegativeProbeSignal, false);
  assert.equal(summary.flags.hasConsoleError, false);
  assert.equal(summary.flags.hasPositiveEvidence, true);
  assert.equal(summary.flags.hasRequiredPositiveEvidence, true);
  assert.equal(summary.positiveEvidence.ok, true);
  assert.equal(summary.positiveEvidence.hasAny, true);
  assert.equal(summary.positiveEvidence.policy, 'require-positive-evidence');
  assert.equal(summary.positiveEvidence.allowEmptyEvidence, false);
  assert.deepEqual(summary.positiveEvidence.missing, []);
  assert.deepEqual(summary.positiveEvidence.required, [...REQUIRED_POSITIVE_FLAGS]);
  assert.deepEqual(summary.positiveEvidence.present, [...REQUIRED_POSITIVE_FLAGS]);
  assert.deepEqual(summary.probeEvidence.negativeSignals, []);
  assert.equal(summary.probeEvidence.wasmInstantiations.length, 2);
  assert.equal(summary.probeEvidence.wasmInstantiations[0].file, 'audit_layout_kernel.wasm');
  assert.equal(summary.probeEvidence.wasmInstantiations[0].exportCount, 23);
  assert.equal(summary.probeEvidence.wasmInstantiations[1].file, 'audit_font_shaper.wasm');
  assert.equal(summary.probeEvidence.wasmInstantiations[1].exportCount, 17);
  assert.equal(summary.probeEvidence.bootPrewarmMs, 171.6);
  assert.deepEqual(summary.probeEvidence.loadFontFamilies, ['Arial']);
  assert.equal(summary.screenshot.success, true);
  assert.equal(summary.screenshot.imageWidth, 355);
  assert.equal(summary.screenshot.imageHeight, 769);
  assert.equal(summary.screenshot.requestedPath, path.join(outDir, 'simulator.png'));
  assert.equal(summary.screenshot.path, path.join(outDir, 'simulator.png'));
  assert.equal(summary.screenshot.pathInsideOutDir, true);
  assert.equal(summary.screenshot.fileExists, true);
  assert.equal(summary.screenshot.fileBytes, 8);
  assert.equal(summary.lifecycle.loginExpiredBefore, false);
  assert.equal(summary.lifecycle.loginExpiredAfter, false);
  assert.equal(summary.lifecycle.skillVersionReported, '0.4.2');
  assert.equal(summary.lifecycle.versionRelation, 'equal');
  assert.equal(summary.lifecycle.skillVersionAfter, '0.4.2');
  assert.equal(summary.lifecycle.versionRelationAfter, 'equal');
  assert.equal(summary.lifecycle.winId, 's0');
  assert.equal(summary.lifecycle.openType, 'newopen');
  assert.equal(summary.lifecycle.refreshSuccess, true);
  assert.equal(summary.lifecycle.closeSuccess, true);
  assert.equal(summary.lifecycle.projectsBeforeCount, 1);
  assert.equal(summary.lifecycle.projectsAfterCount, 1);
  assert.deepEqual(summary.waits, {
    openMs: 8000,
    refreshMs: 60000,
    closeMs: 0,
    pollIntervalMs: 1000,
    applied: [],
  });
  assert.equal(summary.readiness.open.attempts, 1);
  assert.equal(summary.readiness.open.ready, true);
  assert.equal(summary.readiness.open.timedOut, false);
  assert.equal(summary.readiness.open.skipped, false);
  assert.deepEqual(summary.readiness.open.commands, auditCommands);
  assert.equal(summary.readiness.open.rounds.length, 1);
  assert.equal(summary.readiness.open.rounds[0].ready, true);
  assert.equal(summary.readiness.open.rounds[0].elapsedMs >= 0, true);
  assert.equal(summary.readiness.open.rounds[0].commands.length, 2);
  assert.equal(summary.readiness.refresh.attempts, 1);
  assert.equal(summary.readiness.refresh.ready, true);
  assert.equal(summary.readiness.refresh.timedOut, false);
  assert.equal(summary.readiness.refresh.rounds[0].ready, true);
  assert.deepEqual(summary.failures, []);
  assert.equal(summary.aborted, null);

  assert.equal(summary.console.all.command, 'grep -n .');
  assert.equal(summary.console.all.lines.length, 6);
  assert.deepEqual(summary.console.all.lines.map((line) => line.line), [1, 2, 3, 7, 8, 9]);
  assert.equal(summary.console.audit.lines.length, 7);
  assert.equal(summary.console.audit.lineCount, 7);
  assert.equal(summary.console.audit.rawLineCount, 7);
  assert.deepEqual(summary.console.audit.commands, auditCommands);
  assert.deepEqual(summary.console.audit.perCommand.map((item) => item.lineCount), [6, 1]);
  assert.equal(summary.console.error.lines.length, 0);
  assert.deepEqual(summary.console.error.commands, errorCommands);
  assert.equal(summary.console.error.perCommand.length, errorCommands.length);
  assert.equal(summary.console.error.rawLineCount, 0);
  assert.deepEqual(summary.console.wasm.lines.map((line) => line.line), [3, 8, 9]);
  assert.equal(summary.console.loadFont.lines.length, 1);
  assert.equal(summary.console.loadFont.lines[0].line, 6);

  const summaryText = fs.readFileSync(result.summaryPath, 'utf8');
  assert.match(summaryText, /\[证据层级: L3-模拟器\]/);
  assert.match(summaryText, /\[L3-模拟器\]/);
  assert.equal(/\[证据层级:\s*L4/.test(summaryText), false);
  assert.equal(/\[L4-真机\]/.test(summaryText), false);
  assert.equal(summaryText.includes('\r\n'), false);
});

test('runWxL3EngineProbe：自定义 filter 只影响 console-audit 命令与匹配行，keyLines 仍从全部 console 行提取', async (t) => {
  const { root, projectDir, outDir } = setupFixture(t);
  const cliPath = makeFakeCli(t, root);
  const entries = [...FULL_CONSOLE_ENTRIES, { line: 10, level: 'log', message: '[custom] a+b literal' }];
  const fake = makeFakeRunner({ consoleEntries: entries });
  const filters = ['audit-wx-engine', '[custom] a+b'];
  const result = await runWxL3EngineProbe({
    projectDir,
    outDir,
    wechatideCli: cliPath,
    filters,
    runner: fake.runner,
    openWaitMs: 0,
    refreshWaitMs: 0,
    closeWaitMs: 0,
  });
  assert.equal(result.ok, true);
  assert.equal(fake.invalidCommands.length, 0);
  assertAllConsoleCallsUseLiteralGrep(fake.calls);
  assert.deepEqual(result.summary.filters, filters);
  const auditCalls = fake.calls.filter((call) => call.id === '06-console-audit');
  assert.deepEqual(auditCalls.map((call) => call.command), ['grep -n audit-wx-engine', "grep -n '[custom] a+b'"]);
  assert.deepEqual(result.summary.console.audit.commands, ['grep -n audit-wx-engine', "grep -n '[custom] a+b'"]);
  assert.equal(result.summary.console.audit.lines.length, 2);
  assert.equal(result.summary.console.audit.lines.every((line) => filters.some((filter) => line.message.includes(filter))), true);
  assert.equal(result.summary.console.audit.rawLineCount, 2);
  assert.equal(result.summary.console.audit.lineCount, 2);
  assert.deepEqual(result.summary.console.audit.perCommand.map((item) => item.lineCount), [1, 1]);
  // 自定义 filter 不含 audit-wx-build，line 4/5 未被请求（grep -n . 省略无点行）；其余 build 行仍来自 all/wasm/loadFont 并集
  assert.equal(result.summary.keyLines.auditWxBuild.length, 4);
  assert.equal(result.summary.keyLines.auditWxEngine.length, 1);
  assert.equal(result.summary.flags.hasAuditWxBuild, true);
  assert.equal(result.summary.flags.hasAuditWxEngine, true);
  assert.equal(result.summary.flags.hasProbeWasm, true);
  assert.equal(result.summary.flags.hasProbeLoadFont, true);
  assert.equal(result.summary.flags.hasBootPrewarm, true);
  assert.equal(result.summary.flags.hasRequiredPositiveEvidence, true);
  assert.equal(result.summary.readiness.open.skipped, true);
  assert.equal(result.summary.readiness.open.attempts, 0);
  assert.equal(result.summary.readiness.refresh.skipped, true);
  assert.equal(result.summary.readiness.refresh.attempts, 0);
  // 就绪轮询始终覆盖默认 audit 前缀，避免自定义 filter 时看不到正向证据行
  assert.deepEqual(result.summary.readiness.open.commands, [
    'grep -n audit-wx-engine',
    "grep -n '[custom] a+b'",
    'grep -n audit-wx-build',
  ]);
});

test('runWxL3EngineProbe：命令非零退出/success=false/runner 抛出均 fail-closed', async (t) => {
  {
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const base = makeFakeRunner();
    const runner = async (call) => {
      if (call.id === '04-refresh') return { exitCode: 1, stdout: '', stderr: 'CONNECT_ERROR: boom\n' };
      return base.runner(call);
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(result.status, 'fail-closed');
    assert.equal(result.summary.steps.length, STEP_IDS.length);
    const refresh = result.summary.steps.find((step) => step.id === '04-refresh');
    assert.equal(refresh.ok, false);
    assert.equal(refresh.exitCode, 1);
    assert.equal(refresh.failure, 'exit-code-1');
    assert.equal(fs.readFileSync(path.join(outDir, '04-refresh.err'), 'utf8'), 'CONNECT_ERROR: boom\n');
    assert.equal(result.summary.failures.some((failure) => failure.includes('04-refresh')), true);
  }
  {
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const base = makeFakeRunner();
    const runner = async (call) => {
      if (call.id === '03-open') {
        return { exitCode: 0, stdout: jsonEnvelope('open_project_window', { success: false, error: 'already open' }), stderr: '' };
      }
      return base.runner(call);
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(result.status, 'fail-closed');
    const open = result.summary.steps.find((step) => step.id === '03-open');
    assert.equal(open.ok, false);
    assert.equal(open.failure, 'wechatide-result-not-successful');
    assert.equal(result.summary.lifecycle.openType, null);
    assert.equal(result.summary.lifecycle.winId, null);
  }
  {
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const base = makeFakeRunner();
    const runner = async (call) => {
      if (call.id === '06-console-audit') throw new Error('spawn EINVAL');
      return base.runner(call);
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    const audit = result.summary.steps.find((step) => step.id === '06-console-audit');
    assert.equal(audit.ok, false);
    assert.equal(audit.exitCode, null);
    assert.equal(audit.commands.length, 2);
    assert.equal(audit.commands.every((item) => /^runner-error: /.test(item.failure) && item.failure.includes('spawn EINVAL')), true);
    assert.match(audit.failure, /^runner-error: /);
    assert.match(audit.failure, /spawn EINVAL/);
    assert.equal(result.summary.console.audit.lines.length, 0);
    assert.equal(fs.existsSync(path.join(outDir, '06-console-audit-1.out')), true);
    assert.equal(fs.existsSync(path.join(outDir, '06-console-audit-2.out')), true);
  }
});

test('runWxL3EngineProbe：console error 行解析并 fail-closed；error substring（grep -i 真实数组形态）合并去重', async (t) => {
  {
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const entries = [
      ...FULL_CONSOLE_ENTRIES,
      { line: 10, level: 'error', message: 'ReferenceError: foo is not defined' },
      { line: 11, level: 'log', message: 'TypeError: plain error line' },
    ];
    const fake = makeFakeRunner({ consoleEntries: entries });
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner: fake.runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(result.status, 'fail-closed');
    assert.equal(fake.invalidCommands.length, 0);
    assert.equal(result.summary.errorLines.length, 2);
    assert.equal(result.summary.console.error.lines.length, 2);
    assert.equal(result.summary.console.error.lineCount, 2);
    assert.equal(result.summary.console.error.rawLineCount, 5);
    assert.equal(result.summary.errorLines[0].message, 'ReferenceError: foo is not defined');
    assert.equal(result.summary.errorLines[0].level, 'error');
    assert.equal(result.summary.errorLines[0].line, 10);
    assert.equal(result.summary.errorLines[1].message, 'TypeError: plain error line');
    assert.equal(result.summary.errorLines[1].line, null);
    assert.equal(result.summary.flags.hasConsoleError, true);
    assert.equal(result.summary.failures.includes('console-error-lines: 2'), true);
    assert.equal(result.summary.flags.hasProbeWasm, true);
    assert.equal(result.summary.flags.hasRequiredPositiveEvidence, true);
    const errorCommands = result.summary.console.error.commands;
    assert.deepEqual(errorCommands, [...buildErrorCommands(DEFAULT_ERROR_PATTERN), 'grep -n [error]']);
    assert.equal(errorCommands.every((command) => {
      const parsed = parseRealConsoleGrep(command);
      return parsed.valid && !command.includes('|');
    }), true);
    const errorTermRecord = result.summary.console.error.perCommand.find((item) => item.command === 'grep -i error');
    assert.equal(errorTermRecord.rawLineCount, 2);
    assert.equal(errorTermRecord.lineCount, 2);
    assert.equal(errorTermRecord.resultKind, 'array');
    assert.deepEqual(errorTermRecord.rawArray, [
      '[error]', 'ReferenceError: foo is not defined',
      '[log]', 'TypeError: plain error line',
    ]);
    const errorLevelRecord = result.summary.console.error.perCommand.find((item) => item.command === 'grep -n [error]');
    assert.equal(errorLevelRecord.lineCount, 1);
    assert.equal(errorLevelRecord.resultKind, 'string');
    assert.equal('rawArray' in errorLevelRecord, false);
    assert.equal(result.summary.steps.find((step) => step.id === '07-console-error').ok, true);
    assert.equal(result.summary.failures.some((item) => item.includes('console-result')), false);
  }
  {
    // 回归 P2：log 级错误词仅由 grep -i 命中（真实 CLI 返回 JSON 数组，非字符串）→ fail-closed 且保留 error 行证据
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const entries = [...FULL_CONSOLE_ENTRIES, { line: 10, level: 'log', message: 'open failed: RET_NOT_EXISTS path' }];
    const fake = makeFakeRunner({ consoleEntries: entries });
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner: fake.runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(result.status, 'fail-closed');
    assert.equal(fake.invalidCommands.length, 0);
    assert.equal(result.summary.errorLines.length, 1);
    assert.equal(result.summary.errorLines[0].line, null);
    assert.equal(result.summary.errorLines[0].level, 'log');
    assert.equal(result.summary.errorLines[0].message, 'open failed: RET_NOT_EXISTS path');
    assert.equal(result.summary.console.error.lines.length, 1);
    assert.equal(result.summary.console.error.lineCount, 1);
    assert.equal(result.summary.console.error.rawLineCount, 1);
    assert.equal(result.summary.failures.includes('console-error-lines: 1'), true);
    assert.equal(result.summary.failures.some((item) => item.includes('console-result-not-string') || item.includes('console-result-array-non-string')), false);
    assert.equal(result.summary.failures.some((item) => item.startsWith('step-failed: 07-console-error')), false);
    assert.equal(result.summary.flags.hasConsoleError, true);
    assert.equal(result.summary.flags.hasRequiredPositiveEvidence, true);
    assert.equal(result.summary.steps.every((step) => step.ok === true && step.failure === null && step.exitCode === 0), true);
    const errorTermSpecs = buildErrorCommands(DEFAULT_ERROR_PATTERN);
    const retIndex = errorTermSpecs.indexOf('grep -i RET_NOT_EXISTS');
    assert.equal(retIndex >= 0, true);
    const errorStep = result.summary.steps.find((step) => step.id === '07-console-error');
    assert.equal(errorStep.commands[retIndex].command, 'grep -i RET_NOT_EXISTS');
    assert.equal(errorStep.commands[retIndex].ok, true);
    assert.equal(errorStep.commands[retIndex].failure, null);
    assert.equal(errorStep.commands[retIndex].rawLineCount, 1);
    assert.equal(errorStep.commands[retIndex].lineCount, 1);
    const retRecord = result.summary.console.error.perCommand.find((item) => item.command === 'grep -i RET_NOT_EXISTS');
    assert.equal(retRecord.resultKind, 'array');
    assert.deepEqual(retRecord.rawArray, ['[log]', 'open failed: RET_NOT_EXISTS path']);
    assert.equal(retRecord.rawLineCount, 1);
    assert.equal(retRecord.lineCount, 1);
    // 原始输出落盘保留真实数组 JSON 形态
    const rawOut = parseWechatideJson(fs.readFileSync(path.join(outDir, `07-console-error-${retIndex + 1}.out`), 'utf8'));
    assert.equal(rawOut.parseOk, true);
    assert.deepEqual(rawOut.value.result, ['[log]', 'open failed: RET_NOT_EXISTS path']);
  }
  {
    // console-all 的 [error] level 行同样计入（即使 error 词命令返回空）
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const base = makeFakeRunner();
    const runner = async (call) => {
      if (call.id === '05-console-all') {
        return {
          exitCode: 0,
          stdout: jsonEnvelope('get_simulator_console', '1:["[info]","Wechat Lib:3.18.3"]\n2:["[error]","APPID_ERROR: invalid appid"]'),
          stderr: '',
        };
      }
      if (call.id === '07-console-error') {
        return { exitCode: 0, stdout: jsonEnvelope('get_simulator_console', ''), stderr: '' };
      }
      return base.runner(call);
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(result.summary.console.error.lines.length, 0);
    assert.equal(result.summary.errorLines.length, 1);
    assert.equal(result.summary.errorLines[0].message, 'APPID_ERROR: invalid appid');
    assert.equal(result.summary.flags.hasConsoleError, true);
    assert.equal(result.summary.failures.includes('console-error-lines: 1'), true);
  }
  {
    // 自定义 error-pattern 多个字面量词（用 | 分隔）拆成独立 grep -i，大小写不敏感命中
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const entries = [...FULL_CONSOLE_ENTRIES, { line: 10, level: 'log', message: 'engine KABOOM happened' }];
    const fake = makeFakeRunner({ consoleEntries: entries });
    const result = await runWxL3EngineProbe({
      projectDir,
      outDir,
      wechatideCli: cliPath,
      runner: fake.runner,
      errorPattern: 'boom|kaboom',
      openWaitMs: 0,
      refreshWaitMs: 0,
      closeWaitMs: 0,
    });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(fake.invalidCommands.length, 0);
    assert.deepEqual(result.summary.errorTerms, ['boom', 'kaboom']);
    assert.deepEqual(result.summary.console.error.commands, ['grep -i boom', 'grep -i kaboom', 'grep -n [error]']);
    assert.equal(result.summary.errorLines.length, 1);
    assert.equal(result.summary.errorLines[0].message, 'engine KABOOM happened');
    assert.equal(result.summary.errorLines[0].level, 'log');
    assert.equal(result.summary.console.error.rawLineCount, 2);
    assert.equal(result.summary.console.error.lineCount, 1);
    assert.equal(result.summary.console.error.perCommand.find((item) => item.command === 'grep -i kaboom').resultKind, 'array');
    assert.deepEqual(
      result.summary.console.error.perCommand.find((item) => item.command === 'grep -i kaboom').rawArray,
      ['[log]', 'engine KABOOM happened'],
    );
    assert.equal(result.summary.failures.includes('console-error-lines: 1'), true);
    assert.equal(result.summary.failures.some((item) => item.startsWith('probe-negative-signals')), false);
  }
});

test('runWxL3EngineProbe：build-wx.mjs/M431 真实负向探针日志不伪造 ok/正向 flag，且 fail-closed', async (t) => {
  const { root, projectDir, outDir } = setupFixture(t);
  const cliPath = makeFakeCli(t, root);
  const negativeMessages = [
    '[audit-wx-build] probe wasm unavailable: no instantiate host',
    '[audit-wx-build] probe wasm instantiate failed: audit_font_shaper.wasm CompileError: boom',
    '[audit-wx-build] probe wasm error: TypeError: instantiate boom',
    '[audit-wx-build] probe loadFont unavailable',
    '[audit-wx-build] probe loadFont family=null',
    '[audit-wx-build] probe loadFont error: loadFont is not a function',
    '[audit-wx-engine] mount failed game=null code=MOUNT_FAILED stage=kernelMount message="boom"',
  ];
  const entries = negativeMessages.map((message, index) => ({ line: index + 3, level: 'log', message }));
  const fake = makeFakeRunner({ consoleEntries: entries });
  const result = await runWxL3EngineProbe({
    projectDir,
    outDir,
    wechatideCli: cliPath,
    runner: fake.runner,
    openWaitMs: 0,
    refreshWaitMs: 0,
    closeWaitMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
  assert.equal(result.status, 'fail-closed');
  assert.equal(fake.invalidCommands.length, 0);
  assert.equal(result.summary.steps.length, STEP_IDS.length);
  assert.equal(result.summary.steps.every((step) => step.ok === true && step.exitCode === 0), true);
  // 默认 error 词表里的 error/TypeError 字面量命中三条含 error/CompileError 的负向日志（旧 grep -iE 恒空是 Bug2）
  assert.equal(result.summary.errorLines.length, 3);
  assert.equal(result.summary.console.error.lines.length, 3);
  assert.equal(result.summary.flags.hasConsoleError, true);
  assert.equal(result.summary.failures.includes('console-error-lines: 3'), true);

  const { flags, probeEvidence } = result.summary;
  assert.equal(flags.hasProbeWasm, false);
  assert.equal(flags.hasWasmInstantiate, false);
  assert.equal(flags.hasProbeLoadFont, false);
  assert.equal(flags.hasBootPrewarm, false);
  assert.equal(flags.hasMountLine, false);
  assert.equal(flags.hasWasmUnavailable, true);
  assert.equal(flags.hasWasmInstantiateFailed, true);
  assert.equal(flags.hasWasmError, true);
  assert.equal(flags.hasLoadFontUnavailable, true);
  assert.equal(flags.hasLoadFontNull, true);
  assert.equal(flags.hasLoadFontError, true);
  assert.equal(flags.hasMountFailed, true);
  assert.equal(flags.hasNegativeProbeSignal, true);
  assert.equal(flags.hasAuditWxBuild, true);
  assert.equal(flags.hasAuditWxEngine, true);
  assert.equal(flags.hasPositiveEvidence, false);
  assert.equal(flags.hasRequiredPositiveEvidence, false);
  assert.equal(result.summary.positiveEvidence.ok, false);
  assert.equal(result.summary.positiveEvidence.hasAny, false);
  assert.deepEqual(probeEvidence.wasmInstantiations, []);
  assert.deepEqual(probeEvidence.loadFontFamilies, []);
  assert.deepEqual(probeEvidence.mountLines, []);
  assert.equal(probeEvidence.bootPrewarmMs, null);
  assert.deepEqual(probeEvidence.negativeSignals, [
    'hasWasmUnavailable',
    'hasWasmInstantiateFailed',
    'hasWasmError',
    'hasLoadFontUnavailable',
    'hasLoadFontError',
    'hasLoadFontNull',
    'hasMountFailed',
  ]);
  assert.equal(
    result.summary.failures.includes(
      'probe-negative-signals: hasWasmUnavailable, hasWasmInstantiateFailed, hasWasmError, hasLoadFontUnavailable, hasLoadFontError, hasLoadFontNull, hasMountFailed',
    ),
    true,
  );
  assert.equal(result.summary.failures.includes('no-positive-evidence'), true);
  assert.equal(result.summary.evidenceTag, EVIDENCE_TAG);
  assert.equal(result.summary.realDeviceVerified, false);
  assert.equal(result.summary.keyLines.auditWxBuild.length, 6);
  assert.equal(result.summary.keyLines.auditWxEngine.length, 1);
});

test('runWxL3EngineProbe：登录过期/状态未知/坏 JSON 在打开窗口前 fail-closed 中止', async (t) => {
  {
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const calls = [];
    const runner = async (call) => {
      calls.push(call);
      return { exitCode: 0, stdout: jsonEnvelope('check_wechatide_status', { success: true, loginExpired: true }), stderr: '' };
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.deepEqual(calls.map((call) => call.id), ['01-status']);
    assert.equal(result.summary.steps.length, 1);
    assert.equal(result.summary.aborted, 'status-preflight-failed');
    assert.equal(result.summary.steps[0].failure, 'wechatide-login-expired');
    assert.equal(result.summary.lifecycle.loginExpiredBefore, true);
    assert.equal(Object.values(result.summary.flags).every((value) => value === false), true);
    assert.equal(result.summary.readiness.open, null);
    assert.equal(result.summary.readiness.refresh, null);
    assert.equal(fs.existsSync(path.join(outDir, '03-open.out')), false);
  }
  {
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const calls = [];
    const runner = async (call) => {
      calls.push(call);
      return { exitCode: 0, stdout: 'not-json', stderr: '' };
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.deepEqual(calls.map((call) => call.id), ['01-status']);
    assert.equal(result.summary.aborted, 'status-preflight-failed');
    assert.match(result.summary.steps[0].failure, /^json-parse-failed/);
    assert.equal(result.summary.lifecycle.loginExpiredBefore, null);
  }
  {
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const calls = [];
    const runner = async (call) => {
      calls.push(call);
      return { exitCode: 0, stdout: jsonEnvelope('check_wechatide_status', { success: true }), stderr: '' };
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.deepEqual(calls.map((call) => call.id), ['01-status']);
    assert.equal(result.summary.steps[0].failure, 'status-login-state-unknown');
  }
  {
    // versionRelation !== equal：预检 fail-closed，并在 lifecycle 记录上报版本与关系
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const calls = [];
    const runner = async (call) => {
      calls.push(call);
      return {
        exitCode: 0,
        stdout: jsonEnvelope('check_wechatide_status', {
          success: true,
          loginExpired: false,
          skillVersion: '0.4.3',
          versionRelation: 'newer',
        }),
        stderr: '',
      };
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.deepEqual(calls.map((call) => call.id), ['01-status']);
    assert.equal(result.summary.aborted, 'status-preflight-failed');
    assert.equal(result.summary.steps[0].failure, 'wechatide-version-relation-not-equal: newer');
    assert.equal(result.summary.lifecycle.versionRelation, 'newer');
    assert.equal(result.summary.lifecycle.skillVersionReported, '0.4.3');
    assert.equal(result.summary.failures.some((failure) => failure.includes('wechatide-version-relation-not-equal: newer')), true);
    assert.equal(fs.existsSync(path.join(outDir, '03-open.out')), false);
  }
  {
    // versionRelation 缺失：同样 fail-closed
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const calls = [];
    const runner = async (call) => {
      calls.push(call);
      return {
        exitCode: 0,
        stdout: jsonEnvelope('check_wechatide_status', { success: true, loginExpired: false, skillVersion: '0.4.2' }),
        stderr: '',
      };
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.deepEqual(calls.map((call) => call.id), ['01-status']);
    assert.equal(result.summary.steps[0].failure, 'wechatide-version-relation-missing');
    assert.equal(result.summary.lifecycle.versionRelation, null);
    assert.equal(result.summary.lifecycle.skillVersionReported, '0.4.2');
  }
  {
    // 收尾 status（13-status-after）版本关系失配：整轮 fail-closed 并披露上报值
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const base = makeFakeRunner();
    const runner = async (call) => {
      if (call.id === '13-status-after') {
        return {
          exitCode: 0,
          stdout: jsonEnvelope('check_wechatide_status', {
            success: true,
            loginExpired: false,
            skillVersion: '0.4.1',
            versionRelation: 'older',
          }),
          stderr: '',
        };
      }
      return base.runner(call);
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(result.summary.steps.length, STEP_IDS.length);
    const after = result.summary.steps.find((step) => step.id === '13-status-after');
    assert.equal(after.ok, false);
    assert.equal(after.failure, 'wechatide-version-relation-not-equal: older');
    assert.equal(result.summary.lifecycle.versionRelation, 'equal');
    assert.equal(result.summary.lifecycle.versionRelationAfter, 'older');
    assert.equal(result.summary.lifecycle.skillVersionAfter, '0.4.1');
  }
});

test('runWxL3EngineProbe：缺 wechatide CLI / 项目目录不存在 → fail-closed（exit 2），runner 不被调用', async (t) => {
  {
    const { root, projectDir, outDir } = setupFixture(t);
    const missingCli = path.join(root, 'missing-wechatide.cmd');
    let runnerCalls = 0;
    const runner = async () => {
      runnerCalls += 1;
      throw new Error('runner must not be called');
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: missingCli, runner });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_USAGE_ERROR);
    assert.equal(result.status, 'fail-closed');
    assert.equal(result.summary.cli.found, false);
    assert.equal(result.summary.cli.source, 'explicit');
    assert.equal(result.summary.cli.path, missingCli);
    assert.equal(result.summary.steps.length, 0);
    assert.equal(runnerCalls, 0);
    assert.equal(result.summary.failures.some((failure) => failure.startsWith('wechatide-cli-not-found:')), true);
    assert.equal(Object.values(result.summary.flags).every((value) => value === false), true);
    assert.equal(result.summary.evidenceTag, EVIDENCE_TAG);
    assert.deepEqual(fs.readdirSync(outDir), ['summary.json']);
  }
  {
    const { root, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const missingProject = path.join(root, 'does-not-exist');
    let runnerCalls = 0;
    const runner = async () => {
      runnerCalls += 1;
      throw new Error('runner must not be called');
    };
    const result = await runWxL3EngineProbe({ projectDir: missingProject, outDir, wechatideCli: cliPath, runner });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_USAGE_ERROR);
    assert.equal(result.summary.steps.length, 0);
    assert.equal(runnerCalls, 0);
    assert.equal(result.summary.failures.some((failure) => failure.startsWith('project-dir-not-found:')), true);
    assert.deepEqual(fs.readdirSync(outDir), ['summary.json']);
  }
  {
    const { projectDir, outDir } = setupFixture(t);
    let runnerCalls = 0;
    const result = await runWxL3EngineProbe({
      projectDir,
      outDir,
      env: { WECHATIDE_CLI: path.join(outDir, 'nope.cmd') },
      runner: async () => {
        runnerCalls += 1;
        throw new Error('runner must not be called');
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_USAGE_ERROR);
    assert.equal(result.summary.cli.source, 'env:WECHATIDE_CLI');
    assert.equal(result.summary.cli.found, false);
    assert.equal(runnerCalls, 0);
  }
});

test('runWxL3EngineProbe：零正向证据 → fail-closed（no-positive-evidence），不提供洗绿开关', async (t) => {
  {
    // M446 run 1 形态：console 仅 line 1，所有 CLI 步骤成功但零正向证据
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const fake = makeFakeRunner({ consoleEntries: INITIAL_CONSOLE_ENTRIES });
    const result = await runWxL3EngineProbe({
      projectDir,
      outDir,
      wechatideCli: cliPath,
      runner: fake.runner,
      openWaitMs: 0,
      refreshWaitMs: 0,
      closeWaitMs: 0,
    });
    assert.equal(fake.invalidCommands.length, 0);
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(result.status, 'fail-closed');
    assert.equal(result.summary.steps.length, STEP_IDS.length);
    assert.equal(result.summary.steps.every((step) => step.ok === true && step.exitCode === 0), true);
    assert.equal(result.summary.failures.includes('no-positive-evidence'), true);
    assert.equal(result.summary.failures.some((item) => item.startsWith('positive-evidence-incomplete:')), false);
    const { flags, probeEvidence, positiveEvidence } = result.summary;
    assert.equal(flags.hasAuditWxBuild, false);
    assert.equal(flags.hasAuditWxEngine, false);
    assert.equal(flags.hasProbeWasm, false);
    assert.equal(flags.hasWasmInstantiate, false);
    assert.equal(flags.hasProbeLoadFont, false);
    assert.equal(flags.hasBootPrewarm, false);
    assert.equal(flags.hasPositiveEvidence, false);
    assert.equal(flags.hasRequiredPositiveEvidence, false);
    assert.equal(positiveEvidence.ok, false);
    assert.equal(positiveEvidence.hasAny, false);
    assert.equal(positiveEvidence.allowEmptyEvidence, false);
    assert.equal(positiveEvidence.policy, 'require-positive-evidence');
    assert.deepEqual(positiveEvidence.missing, [...REQUIRED_POSITIVE_FLAGS]);
    assert.equal(probeEvidence.bootPrewarmMs, null);
    assert.deepEqual(probeEvidence.wasmInstantiations, []);
    assert.deepEqual(probeEvidence.loadFontFamilies, []);
    assert.equal(result.summary.console.all.lineCount, 1);
    assert.equal(result.summary.console.audit.lineCount, 0);
    assert.equal(result.summary.environment.wechatLib, '3.18.3, 2026.12.23 17:30:42');
    const onDisk = JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8'));
    assert.equal(onDisk.ok, false);
    assert.equal(onDisk.status, 'fail-closed');
    assert.equal(onDisk.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(onDisk.failures.includes('no-positive-evidence'), true);
  }
  {
    // 部分正向证据：missing 精确列出缺失项，仍 fail-closed
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const entries = [FULL_CONSOLE_ENTRIES[0], FULL_CONSOLE_ENTRIES[5]];
    const fake = makeFakeRunner({ consoleEntries: entries });
    const result = await runWxL3EngineProbe({
      projectDir,
      outDir,
      wechatideCli: cliPath,
      runner: fake.runner,
      openWaitMs: 0,
      refreshWaitMs: 0,
      closeWaitMs: 0,
    });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(result.status, 'fail-closed');
    assert.equal(result.summary.flags.hasProbeLoadFont, true);
    assert.equal(result.summary.flags.hasAuditWxBuild, true);
    assert.equal(result.summary.flags.hasPositiveEvidence, true);
    assert.equal(result.summary.flags.hasRequiredPositiveEvidence, false);
    assert.equal(result.summary.positiveEvidence.ok, false);
    assert.equal(result.summary.positiveEvidence.hasAny, true);
    assert.deepEqual(result.summary.positiveEvidence.missing, [
      'hasAuditWxEngine',
      'hasProbeWasm',
      'hasWasmInstantiate',
      'hasBootPrewarm',
    ]);
    assert.equal(
      result.summary.failures.includes('positive-evidence-incomplete: missing hasAuditWxEngine, hasProbeWasm, hasWasmInstantiate, hasBootPrewarm'),
      true,
    );
  }
  {
    // 就绪轮询超时 + 零正向证据：有界退出（attempts 3 / elapsed 600ms），仍 fail-closed
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const fake = makeFakeRunner({ withholdAfterRefresh: 999 });
    const slept = [];
    let fakeNow = 1000;
    const result = await runWxL3EngineProbe({
      projectDir,
      outDir,
      wechatideCli: cliPath,
      runner: fake.runner,
      sleep: async (ms) => { slept.push(ms); },
      nowMs: () => fakeNow,
      openWaitMs: 0,
      refreshWaitMs: 600,
      pollIntervalMs: 200,
      closeWaitMs: 0,
    });
    assert.deepEqual(slept, [200, 400]);
    assert.equal(result.summary.readiness.open.skipped, true);
    const refreshReadiness = result.summary.readiness.refresh;
    assert.equal(refreshReadiness.attempts, 3);
    assert.equal(refreshReadiness.ready, false);
    assert.equal(refreshReadiness.timedOut, true);
    assert.equal(refreshReadiness.elapsedMs, 600);
    assert.equal(refreshReadiness.rounds.length, 3);
    assert.deepEqual(refreshReadiness.rounds.map((round) => round.ready), [false, false, false]);
    assert.equal(refreshReadiness.rounds[0].missing.includes('hasProbeWasm'), true);
    assert.equal(refreshReadiness.attempts < MAX_READINESS_ATTEMPTS, true);
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(result.summary.failures.includes('no-positive-evidence'), true);
    assert.equal(fake.invalidCommands.length, 0);
  }
});

test('runWxL3EngineProbe：等待重试直到正向行（open/refresh 有界退避，记录尝试次数与耗时）', async (t) => {
  {
    // refresh 后就绪：前 2 轮（每轮 2 条 filter 命令，共 4 次 console 调用）仅 line 1，第 3 轮出现完整正向行
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const fake = makeFakeRunner({ withholdAfterRefresh: 4 });
    const slept = [];
    let fakeNow = 5000;
    const result = await runWxL3EngineProbe({
      projectDir,
      outDir,
      wechatideCli: cliPath,
      runner: fake.runner,
      sleep: async (ms) => { slept.push(ms); },
      nowMs: () => fakeNow,
      openWaitMs: 0,
      refreshWaitMs: 5000,
      pollIntervalMs: 250,
      closeWaitMs: 0,
    });
    assert.deepEqual(slept, [250, 500]);
    const refreshReadiness = result.summary.readiness.refresh;
    assert.equal(refreshReadiness.skipped, false);
    assert.equal(refreshReadiness.attempts, 3);
    assert.equal(refreshReadiness.ready, true);
    assert.equal(refreshReadiness.timedOut, false);
    assert.equal(refreshReadiness.elapsedMs, 750);
    assert.equal(refreshReadiness.rounds.length, 3);
    assert.deepEqual(refreshReadiness.rounds.map((round) => round.ready), [false, false, true]);
    assert.deepEqual(refreshReadiness.rounds.map((round) => round.elapsedMs), [0, 250, 750]);
    assert.equal(refreshReadiness.rounds[0].lineCount, 0);
    assert.equal(refreshReadiness.rounds[2].missing.length, 0);
    assert.equal(refreshReadiness.rounds[2].lineCount, 7);
    assert.equal(result.summary.readiness.open.skipped, true);
    assert.equal(result.summary.readiness.open.attempts, 0);
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, EXIT_OK);
    assert.equal(result.status, 'ok');
    assert.equal(fake.invalidCommands.length, 0);
    assertAllConsoleCallsUseLiteralGrep(fake.calls);
    // 就绪后才做正式采集，关键行仍完整（Bug3 关键行不丢）
    assert.equal(result.summary.keyLines.auditWxBuild.length, 6);
    assert.equal(result.summary.keyLines.auditWxEngine.length, 1);
    assert.equal(result.summary.flags.hasRequiredPositiveEvidence, true);
    // 轮询原始输出落盘：每个 attempt × 每条 filter 命令各一份 .out/.err
    for (const attempt of [1, 2, 3]) {
      for (const index of [1, 2]) {
        const outPath = path.join(outDir, `04-refresh-ready-${attempt}-${index}.out`);
        assert.equal(fs.existsSync(outPath), true, `缺少 ${outPath}`);
        assert.equal(fs.existsSync(path.join(outDir, `04-refresh-ready-${attempt}-${index}.err`)), true);
      }
    }
    const round1Result = parseWechatideJson(fs.readFileSync(path.join(outDir, '04-refresh-ready-1-1.out'), 'utf8')).value.result;
    assert.equal(round1Result, '');
    const round3BuildLines = parseConsoleLines(parseWechatideJson(fs.readFileSync(path.join(outDir, '04-refresh-ready-3-1.out'), 'utf8')).value.result);
    assert.equal(round3BuildLines.length, 6);
    // 轮询 calls 顺序核对
    const refreshReadyCalls = fake.calls.filter((call) => call.id === '04-refresh-ready');
    assert.equal(refreshReadyCalls.length, 6);
    assert.deepEqual(refreshReadyCalls.map((call) => call.command), [
      'grep -n audit-wx-build', 'grep -n audit-wx-engine',
      'grep -n audit-wx-build', 'grep -n audit-wx-engine',
      'grep -n audit-wx-build', 'grep -n audit-wx-engine',
    ]);
  }
  {
    // open 后就绪：前 2 轮（4 次 console 调用）仅 line 1，第 3 轮出现完整正向行；refresh 轮询预算 0 跳过
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const fake = makeFakeRunner({ withholdAfterOpen: 4 });
    const slept = [];
    let fakeNow = 9000;
    const result = await runWxL3EngineProbe({
      projectDir,
      outDir,
      wechatideCli: cliPath,
      runner: fake.runner,
      sleep: async (ms) => { slept.push(ms); },
      nowMs: () => fakeNow,
      openWaitMs: 1000,
      refreshWaitMs: 0,
      pollIntervalMs: 200,
      closeWaitMs: 0,
    });
    assert.deepEqual(slept, [200, 400]);
    const openReadiness = result.summary.readiness.open;
    assert.equal(openReadiness.skipped, false);
    assert.equal(openReadiness.attempts, 3);
    assert.equal(openReadiness.ready, true);
    assert.equal(openReadiness.timedOut, false);
    assert.equal(openReadiness.elapsedMs, 600);
    assert.deepEqual(openReadiness.rounds.map((round) => round.ready), [false, false, true]);
    assert.equal(result.summary.readiness.refresh.skipped, true);
    assert.equal(result.summary.readiness.refresh.attempts, 0);
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, EXIT_OK);
    assert.equal(fake.invalidCommands.length, 0);
    const openReadyCalls = fake.calls.filter((call) => call.id === '03-open-ready');
    assert.equal(openReadyCalls.length, 6);
  }
});

test('runWxL3EngineProbe：就绪轮询捕获的 console 行并入 console.audit（正式采集缓冲旋转为空仍保留正向证据）', async (t) => {
  const { root, projectDir, outDir } = setupFixture(t);
  const cliPath = makeFakeCli(t, root);
  const base = makeFakeRunner();
  const emptyConsole = () => ({
    exitCode: 0,
    stdout: jsonEnvelope('get_simulator_console', ''),
    stderr: '',
  });
  const runner = async (call) => {
    if (['05-console-all', '06-console-audit', '07-console-error', '08-console-wasm', '09-console-loadfont'].includes(call.id)) {
      return emptyConsole();
    }
    return base.runner(call);
  };
  const result = await runWxL3EngineProbe({
    projectDir,
    outDir,
    wechatideCli: cliPath,
    runner,
    openWaitMs: 1000,
    refreshWaitMs: 0,
    pollIntervalMs: 200,
    closeWaitMs: 0,
  });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, EXIT_OK);
  assert.equal(result.status, 'ok');
  assert.equal(result.summary.readiness.open.ready, true);
  assert.equal(result.summary.readiness.open.attempts, 1);
  assert.equal(result.summary.readiness.open.capturedLineCount, 7);
  assert.equal(result.summary.console.audit.rawLineCount, 0);
  assert.equal(result.summary.console.audit.lineCount, 7);
  assert.equal(result.summary.console.audit.lines.length, 7);
  assert.equal(result.summary.keyLines.auditWxBuild.length, 6);
  assert.equal(result.summary.keyLines.auditWxEngine.length, 1);
  assert.equal(result.summary.flags.hasRequiredPositiveEvidence, true);
  assert.equal(result.summary.probeEvidence.wasmInstantiations.length, 2);
  assert.deepEqual(result.summary.probeEvidence.loadFontFamilies, ['Arial']);
  assert.equal(result.summary.errorLines.length, 0);
  assert.deepEqual(result.summary.failures, []);
});

test('runWxL3EngineProbe：直接调用同样拒绝 out 落在 audit/reports（含大小写变体与 ..hidden 绕过）', async (t) => {
  const { projectDir } = setupFixture(t);
  const reportsOut = path.join(AUDIT_ROOT, 'RePoRtS', 'm436-should-not-exist');
  await assert.rejects(
    () => runWxL3EngineProbe({ projectDir, outDir: reportsOut, runner: async () => ({ exitCode: 0, stdout: '', stderr: '' }) }),
    /refuse-reports-write/,
  );
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'reports', 'm436-should-not-exist')), false);
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'RePoRtS', 'm436-should-not-exist')), false);

  // reports/..hidden：path.relative 为 "..hidden"，曾被 startsWith('..') 误判为越界
  const hiddenOut = path.join(AUDIT_ROOT, 'reports', '..hidden-m436');
  await assert.rejects(
    () => runWxL3EngineProbe({ projectDir, outDir: hiddenOut, runner: async () => ({ exitCode: 0, stdout: '', stderr: '' }) }),
    /refuse-reports-write/,
  );
  assert.equal(fs.existsSync(hiddenOut), false);
});

test('runWxL3EngineProbe：拒绝 out 等于或位于 project 内（不污染工程目录）', async (t) => {
  for (const makeOut of [
    (projectDir) => projectDir,
    (projectDir) => path.join(projectDir, 'out'),
    (projectDir) => path.join(projectDir, '..hidden-out'),
    (projectDir) => path.join(projectDir, 'a', 'b'),
  ]) {
    const { root, projectDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const outDir = makeOut(projectDir);
    let runnerCalls = 0;
    await assert.rejects(
      () => runWxL3EngineProbe({
        projectDir,
        outDir,
        wechatideCli: cliPath,
        runner: async () => {
          runnerCalls += 1;
          return { exitCode: 0, stdout: '', stderr: '' };
        },
      }),
      /refuse-out-inside-project/,
    );
    assert.equal(runnerCalls, 0);
    assert.deepEqual(fs.readdirSync(projectDir), []);
  }
});

test('runWxL3EngineProbe：默认预算 8000/60000 下首轮就绪不 sleep，close 固定等待 2000ms 经可注入 sleep', async (t) => {
  const { root, projectDir, outDir } = setupFixture(t);
  const cliPath = makeFakeCli(t, root);
  const fake = makeFakeRunner();
  const slept = [];
  const result = await runWxL3EngineProbe({
    projectDir,
    outDir,
    wechatideCli: cliPath,
    runner: fake.runner,
    sleep: async (ms) => { slept.push(ms); },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(slept, [2000]);
  assert.deepEqual(result.summary.waits, {
    openMs: 8000,
    refreshMs: 60000,
    closeMs: 2000,
    pollIntervalMs: 1000,
    applied: [
      { after: '11-close', ms: 2000 },
    ],
  });
  assert.equal(result.summary.readiness.open.attempts, 1);
  assert.equal(result.summary.readiness.open.ready, true);
  assert.equal(result.summary.readiness.refresh.attempts, 1);
  assert.equal(result.summary.readiness.refresh.ready, true);
});

test('runWxL3EngineProbe：自定义 screenshot/summary 文件名仅落 out 目录', async (t) => {
  const { root, projectDir, outDir } = setupFixture(t);
  const cliPath = makeFakeCli(t, root);
  const fake = makeFakeRunner();
  const result = await runWxL3EngineProbe({
    projectDir,
    outDir,
    wechatideCli: cliPath,
    runner: fake.runner,
    screenshotName: 'shot-m436.png',
    summaryName: 'summary-alt.json',
    openWaitMs: 0,
    refreshWaitMs: 0,
    closeWaitMs: 0,
  });
  assert.equal(result.ok, true);
  assert.equal(result.summaryPath, path.join(outDir, 'summary-alt.json'));
  assert.equal(fs.existsSync(path.join(outDir, 'summary-alt.json')), true);
  assert.equal(fs.existsSync(path.join(outDir, 'summary.json')), false);
  const shotCall = fake.calls.find((call) => call.id === '10-screenshot');
  const pathIndex = shotCall.args.indexOf('--path');
  assert.equal(shotCall.args[pathIndex + 1], path.join(outDir, 'shot-m436.png'));
  assert.equal(result.summary.screenshot.requestedPath, path.join(outDir, 'shot-m436.png'));
  assert.equal(result.summary.screenshot.fileExists, true);
  assert.equal(result.summary.screenshot.fileBytes, 8);
  assert.equal(fs.existsSync(path.join(outDir, 'shot-m436.png')), true);
});

test('runWxL3EngineProbe：截图落盘校验（缺失/空文件/返回路径越界）fail-closed', async (t) => {
  {
    // 返回 success:true 但 outDir 下没有截图文件 → screenshot-file-missing
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const fake = makeFakeRunner({
      overrides: {
        '10-screenshot': (call) => {
          const requested = call.args[call.args.indexOf('--path') + 1];
          return {
            exitCode: 0,
            stdout: jsonEnvelope('simulator_screenshot', { success: true, path: requested, imageWidth: 355, imageHeight: 769 }),
            stderr: '',
          };
        },
      },
    });
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner: fake.runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(result.status, 'fail-closed');
    assert.equal(result.summary.steps.length, STEP_IDS.length);
    const shot = result.summary.steps.find((step) => step.id === '10-screenshot');
    assert.equal(shot.ok, false);
    assert.equal(shot.failure, 'screenshot-file-missing');
    assert.equal(result.summary.screenshot.success, true);
    assert.equal(result.summary.screenshot.pathInsideOutDir, true);
    assert.equal(result.summary.screenshot.fileExists, false);
    assert.equal(result.summary.screenshot.fileBytes, null);
    assert.equal(result.summary.failures.includes('step-failed: 10-screenshot: screenshot-file-missing'), true);
    assert.equal(result.summary.steps.find((step) => step.id === '11-close').ok, true);
    assert.equal(fs.existsSync(path.join(outDir, 'simulator.png')), false);
  }
  {
    // 落盘 0 字节 → screenshot-file-empty
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const fake = makeFakeRunner({
      overrides: {
        '10-screenshot': (call) => {
          const requested = call.args[call.args.indexOf('--path') + 1];
          fs.writeFileSync(requested, Buffer.alloc(0));
          return {
            exitCode: 0,
            stdout: jsonEnvelope('simulator_screenshot', { success: true, path: requested, imageWidth: 355, imageHeight: 769 }),
            stderr: '',
          };
        },
      },
    });
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner: fake.runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    const shot = result.summary.steps.find((step) => step.id === '10-screenshot');
    assert.equal(shot.failure, 'screenshot-file-empty');
    assert.equal(result.summary.screenshot.fileExists, true);
    assert.equal(result.summary.screenshot.fileBytes, 0);
    assert.equal(result.summary.failures.includes('step-failed: 10-screenshot: screenshot-file-empty'), true);
  }
  {
    // 返回路径位于 outDir 之外 → screenshot-path-outside-out-dir
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const outsidePath = path.join(root, 'outside.png');
    const base = makeFakeRunner();
    const runner = async (call) => {
      if (call.id === '10-screenshot') {
        const baseResult = await base.runner(call);
        const parsedOut = JSON.parse(baseResult.stdout.replace(/^\ufeff/, ''));
        parsedOut.result.path = outsidePath;
        return { exitCode: 0, stdout: `\ufeff${JSON.stringify(parsedOut)}`, stderr: '' };
      }
      return base.runner(call);
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    const shot = result.summary.steps.find((step) => step.id === '10-screenshot');
    assert.equal(shot.failure, 'screenshot-path-outside-out-dir');
    assert.equal(result.summary.screenshot.path, outsidePath);
    assert.equal(result.summary.screenshot.pathInsideOutDir, false);
    assert.equal(result.summary.failures.includes('step-failed: 10-screenshot: screenshot-path-outside-out-dir'), true);
    assert.equal(fs.existsSync(outsidePath), false);
    assert.equal(result.summary.steps.find((step) => step.id === '11-close').ok, true);
  }
});

test('createDefaultRunner：Windows .cmd 经 ComSpec（中文/空格路径）、.exe 直调、错误归一', () => {
  const calls = [];
  const fakeSpawn = (file, args, options) => {
    calls.push({ file, args, options });
    if (file === 'cmd.exe') return { status: 0, stdout: Buffer.from('{"ok":true}'), stderr: '', error: undefined };
    if (file === 'C:\\tools\\wechatide.exe') return { status: 2, stdout: '', stderr: 'err', error: undefined };
    if (file === 'missing.exe') {
      return {
        status: null,
        stdout: '',
        stderr: '',
        error: Object.assign(new Error('spawn missing.exe ENOENT'), { code: 'ENOENT' }),
      };
    }
    throw new Error('spawn boom');
  };
  const runner = createDefaultRunner({ spawnSyncImpl: fakeSpawn, platform: 'win32', comspec: 'cmd.exe', timeoutMs: 999 });
  const file = 'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\wechatide.cmd';
  const args = [
    '-c', 'dsh', 'get_simulator_console',
    '--project', 'C:\\a b\\proj',
    '--command', 'grep -n audit-wx-build',
  ];
  const res = runner({ file, args, timeoutMs: 1234 });
  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, '{"ok":true}');
  assert.equal(res.error, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'cmd.exe');
  assert.equal(calls[0].args[0], '/d');
  assert.equal(calls[0].args[1], '/s');
  assert.equal(calls[0].args[2], '/c');
  const line = calls[0].args[3];
  assert.equal(line.startsWith('""'), true);
  assert.equal(line.includes('微信web开发者工具\\wechatide.cmd"'), true);
  assert.equal(line.includes('--project "C:\\a b\\proj"'), true);
  assert.equal(line.includes('--command "grep -n audit-wx-build"'), true);
  assert.equal(calls[0].options.windowsVerbatimArguments, true);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(calls[0].options.encoding, 'utf8');
  assert.equal(calls[0].options.timeout, 1234);

  const exeRes = runner({ file: 'C:\\tools\\wechatide.exe', args: ['-c', 'dsh'] });
  assert.equal(exeRes.exitCode, 2);
  assert.equal(exeRes.stderr, 'err');
  assert.equal(calls[1].file, 'C:\\tools\\wechatide.exe');
  assert.deepEqual(calls[1].args, ['-c', 'dsh']);
  assert.equal(calls[1].options.windowsVerbatimArguments, undefined);
  assert.equal(calls[1].options.timeout, 999);

  const missingRes = runner({ file: 'missing.exe', args: [] });
  assert.equal(missingRes.exitCode, null);
  assert.match(missingRes.error, /ENOENT/);

  const thrownRes = runner({ file: 'boom.exe', args: [] });
  assert.equal(thrownRes.exitCode, null);
  assert.match(thrownRes.error, /spawn boom/);
});

test('main / CLI：--help 退出 0；参数错误不写盘；零证据真实退出 1；缺 CLI 真实进程退出 2 且只写 summary.json', async (t) => {
  {
    let out = '';
    let err = '';
    const code = await main(['--help'], { writeStdout: (s) => { out += s; }, writeStderr: (s) => { err += s; } });
    assert.equal(code, EXIT_OK);
    assert.match(out, /用法：node audit\/tools\/wx-evidence-prep\/wx-l3-engine-probe\.mjs/);
    assert.match(out, /\[证据层级: L3-模拟器\]/);
    assert.match(out, /\[L3-模拟器\]/);
    assert.match(out, /--filter <literal>/);
    assert.match(out, /--poll-interval-ms <ms>/);
    assert.match(out, /字面量 substring \+ 独立 -n \/ -i/);
    assert.match(out, /no-positive-evidence/);
    assert.equal(err, '');
    assert.equal(formatUsage().includes('退出码：0=采集完成、正向证据齐全、console error 为空且无负向探针信号'), true);
    assert.match(formatUsage(), /--out <dir>.*不得等于或位于 --project 内/);
  }
  {
    const root = makeTempDir(t, 'wx-l3-main-');
    const outDir = path.join(root, 'should-not-exist');
    let out = '';
    let err = '';
    const code = await main(['--project', 'relative/proj', '--out', outDir], { writeStdout: (s) => { out += s; }, writeStderr: (s) => { err += s; } });
    assert.equal(code, EXIT_USAGE_ERROR);
    assert.match(err, /usage-error: --project 必须是绝对路径/);
    assert.equal(out, '');
    assert.equal(fs.existsSync(outDir), false);
  }
  {
    const root = makeTempDir(t, 'wx-l3-main-');
    const projectDir = path.join(root, 'project');
    fs.mkdirSync(projectDir, { recursive: true });
    const reportsOut = path.join(AUDIT_ROOT, 'REPORTS', 'm436-main-should-not-exist');
    let out = '';
    let err = '';
    const code = await main(['--project', projectDir, '--out', reportsOut], { writeStdout: (s) => { out += s; }, writeStderr: (s) => { err += s; } });
    assert.equal(code, EXIT_USAGE_ERROR);
    assert.match(err, /refuse-reports-write/);
    assert.equal(out, '');
    assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'reports', 'm436-main-should-not-exist')), false);
  }
  {
    const root = makeTempDir(t, 'wx-l3-main-');
    const projectDir = path.join(root, 'project');
    const outDir = path.join(root, 'out');
    fs.mkdirSync(projectDir, { recursive: true });
    const fake = makeFakeRunner();
    let out = '';
    let err = '';
    const code = await main(
      [
        '--project', projectDir, '--out', outDir,
        '--wechatide', path.join(root, 'fake.cmd'),
        '--open-wait-ms', '0', '--refresh-wait-ms', '0', '--close-wait-ms', '0',
        '--poll-interval-ms', '250',
      ],
      {
        runner: fake.runner,
        fileExists: () => true,
        now: () => '2026-12-26T02:00:00.000Z',
        writeStdout: (s) => { out += s; },
        writeStderr: (s) => { err += s; },
      },
    );
    assert.equal(code, EXIT_OK);
    assert.equal(fake.invalidCommands.length, 0);
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.evidenceTag, EVIDENCE_TAG);
    assert.equal(parsed.positiveEvidence.ok, true);
    assert.equal(err, '');
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8')).ok, true);
  }
  {
    // CLI 零正向证据：解析成功但 exit 1 fail-closed，stderr 明确 no-positive-evidence
    const root = makeTempDir(t, 'wx-l3-main-');
    const projectDir = path.join(root, 'project');
    const outDir = path.join(root, 'out');
    fs.mkdirSync(projectDir, { recursive: true });
    const fake = makeFakeRunner({ consoleEntries: INITIAL_CONSOLE_ENTRIES });
    let out = '';
    let err = '';
    const code = await main(
      [
        '--project', projectDir, '--out', outDir,
        '--wechatide', path.join(root, 'fake.cmd'),
        '--open-wait-ms', '0', '--refresh-wait-ms', '0', '--close-wait-ms', '0',
      ],
      {
        runner: fake.runner,
        fileExists: () => true,
        writeStdout: (s) => { out += s; },
        writeStderr: (s) => { err += s; },
      },
    );
    assert.equal(code, EXIT_FAIL_CLOSED);
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.status, 'fail-closed');
    assert.equal(parsed.failures.includes('no-positive-evidence'), true);
    assert.match(err, /fail-closed \(\[证据层级: L3-模拟器\]\): .*no-positive-evidence/);
  }
  {
    // 真实子进程：显式指向不存在的 wechatide CLI → 退出 2，fail-closed，不启动任何模拟器
    const root = makeTempDir(t, 'wx-l3-main-');
    const projectDir = path.join(root, 'project');
    const outDir = path.join(root, 'out');
    fs.mkdirSync(projectDir, { recursive: true });
    const missingCli = path.join(root, 'no-such-wechatide.cmd');
    const child = spawnSync(
      process.execPath,
      [TOOL_PATH, '--project', projectDir, '--out', outDir, '--wechatide', missingCli],
      { encoding: 'utf8', windowsHide: true, timeout: 30000 },
    );
    assert.equal(child.status, EXIT_USAGE_ERROR, `stderr=${child.stderr}`);
    const summary = JSON.parse(child.stdout);
    assert.equal(summary.ok, false);
    assert.equal(summary.status, 'fail-closed');
    assert.equal(summary.cli.found, false);
    assert.equal(summary.steps.length, 0);
    assert.match(child.stderr, /fail-closed \(\[证据层级: L3-模拟器\]\)/);
    assert.deepEqual(fs.readdirSync(outDir), ['summary.json']);
    const summaryText = fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8');
    assert.equal(/\[证据层级:\s*L4/.test(summaryText), false);
    assert.equal(/\[L4-真机\]/.test(summaryText), false);
    assert.equal(summaryText.includes('\r\n'), false);
  }
});
