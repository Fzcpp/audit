import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import {
  AUDIT_ROOT,
  DEFAULT_ERROR_PATTERN,
  DEFAULT_FILTERS,
  DEFAULT_WECHATIDE_CLI,
  EVIDENCE_LAYER,
  EVIDENCE_TAG,
  EXIT_FAIL_CLOSED,
  EXIT_OK,
  EXIT_USAGE_ERROR,
  LAYER_TAG,
  REPORTS_DIR,
  SUMMARY_SCHEMA,
  buildConsoleAuditCommand,
  buildErrorCommand,
  buildFilterEre,
  buildProbeSteps,
  createDefaultRunner,
  deriveProbeSignals,
  escapeEreLiteral,
  formatUsage,
  isPathInsideOrEqual,
  main,
  parseConsoleLines,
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

// M404 l3-m404.ps1 实测输出形态的夹具（行号/level/message 保持与报告一致）。
const BUILD_LINE_1 = '3:["[log]","[audit-wx-build] subpackage loaded: audit-smoke"]';
const BUILD_LINE_2 = '4:["[log]","[audit-wx-build] air1 sections=2 bytes=168 pool=ok poolCount=1 name=audit-smoke"]';
const LOADFONT_LINE = '5:["[log]","[audit-wx-build] probe loadFont family=Arial"]';
const CANVAS_LINE = '6:["[log]","[audit-wx-build] probe canvas2d ok measure=11.699981689453125"]';
const WASM_LINE = '7:["[log]","[audit-wx-build] probe wasm instantiate ok: audit_font_shaper.wasm exports=memory,fs_advance_of,fs_ascender_px,fs_check_shaping,fs_descender_px,fs_fill_advances,fs_font_hash,fs_input_capacity,fs_input_ensure_capacity,fs_input_ptr,fs_kern_of,fs_line_height_px,fs_output_ptr,fs_parse_face,fs_units_per_em,__data_end,__heap_base"]';
const BOOT_LINE = '8:["[log]","[audit-wx-engine] boot prewarm ok bootPrewarmMs=12.5"]';
const MOUNT_LINE = '9:["[log]","[audit-wx-engine] mount game=boxhead syncMs=4.2"]';
const ALL_CONSOLE_LINES = [BUILD_LINE_1, BUILD_LINE_2, LOADFONT_LINE, CANVAS_LINE, WASM_LINE, BOOT_LINE, MOUNT_LINE];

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

function consolePayload(lines) {
  return lines.join('\n');
}

/** fake runner：按 M404 输出格式返回全部 13 步结果，可被 overrides[id|tool] 覆盖。 */
function makeFakeRunner(overrides = {}) {
  const calls = [];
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
        return { exitCode: 0, stdout: jsonEnvelope('open_project_window', { success: true, type: 'newopen', winId: 's0' }), stderr: '' };
      case 'simulator_refresh':
        return { exitCode: 0, stdout: jsonEnvelope('simulator_refresh', { success: true }), stderr: '' };
      case 'close_project_window':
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
        if (call.id === '05-console-all') {
          return {
            exitCode: 0,
            stdout: jsonEnvelope('get_simulator_console', consolePayload([
              '1:["[info]","Wechat Lib:3.18.3, 2026.12.23 17:30:42"]',
              '--',
              ...ALL_CONSOLE_LINES,
            ])),
            stderr: '',
          };
        }
        if (call.id === '06-console-audit') {
          return { exitCode: 0, stdout: jsonEnvelope('get_simulator_console', consolePayload(ALL_CONSOLE_LINES)), stderr: '' };
        }
        if (call.id === '07-console-error') {
          return { exitCode: 0, stdout: jsonEnvelope('get_simulator_console', ''), stderr: '' };
        }
        if (call.id === '08-console-wasm') {
          return { exitCode: 0, stdout: jsonEnvelope('get_simulator_console', WASM_LINE), stderr: '' };
        }
        if (call.id === '09-console-loadfont') {
          return { exitCode: 0, stdout: jsonEnvelope('get_simulator_console', LOADFONT_LINE), stderr: '' };
        }
        throw new Error(`unexpected console step ${call.id}`);
      }
      default:
        throw new Error(`unexpected tool ${call.tool}`);
    }
  };
  return { runner, calls };
}

test('parseProbeArgs：必填/默认值/重复 filter/绝对 project/文件名与 reports 守卫', (t) => {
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
  assert.equal(parsed.skillVersion, '0.4.2');
  assert.equal(parsed.openWaitMs, 8000);
  assert.equal(parsed.refreshWaitMs, 12000);
  assert.equal(parsed.closeWaitMs, 2000);
  assert.equal(parsed.timeoutMs, 120000);
  assert.equal(parsed.screenshotName, 'simulator.png');
  assert.equal(parsed.summaryName, 'summary.json');
  assert.equal(parsed.wechatideCli, null);

  const custom = parseProbeArgs([
    '--project', projectDir, '--out', outDir,
    '--filter', 'audit-wx-engine', '--filter=custom-[a]+',
    '--error-pattern', 'error|boom',
    '--wechatide', 'C:\\wx\\wechatide.cmd',
    '--skill-version', '0.4.3',
    '--open-wait-ms', '0', '--refresh-wait-ms=1', '--close-wait-ms', '2',
    '--screenshot-name', 'shot.png', '--summary-name', 'summary-alt.json',
    '--timeout-ms', '5000',
  ]);
  assert.deepEqual(custom.filters, ['audit-wx-engine', 'custom-[a]+']);
  assert.equal(custom.errorPattern, 'error|boom');
  assert.equal(custom.wechatideCli, 'C:\\wx\\wechatide.cmd');
  assert.equal(custom.skillVersion, '0.4.3');
  assert.equal(custom.openWaitMs, 0);
  assert.equal(custom.refreshWaitMs, 1);
  assert.equal(custom.closeWaitMs, 2);
  assert.equal(custom.screenshotName, 'shot.png');
  assert.equal(custom.summaryName, 'summary-alt.json');
  assert.equal(custom.timeoutMs, 5000);

  assert.deepEqual(parseProbeArgs(['--help']), { help: true });
  assert.deepEqual(parseProbeArgs(['--project', 'x', '-h']), { help: true });

  assert.throws(() => parseProbeArgs(['--out', outDir]), /缺少必填参数 --project/);
  assert.throws(() => parseProbeArgs(['--project', projectDir]), /缺少必填参数 --out/);
  assert.throws(() => parseProbeArgs(['--project', 'relative/project', '--out', outDir]), /--project 必须是绝对路径/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--bogus', '1']), /未知参数/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--open-wait-ms', '-1']), /--open-wait-ms 需要非负整数/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--refresh-wait-ms', 'abc']), /--refresh-wait-ms 需要非负整数/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--timeout-ms', '0']), /--timeout-ms 超出允许范围/);
  assert.throws(() => parseProbeArgs(['--project', projectDir, '--out', outDir, '--filter', '']), /参数值不能为空/);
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

test('parseConsoleLines：M404 行格式/分隔符/非 JSON 行/CRLF', () => {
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

  assert.deepEqual(parseConsoleLines(''), []);
  assert.deepEqual(parseConsoleLines('   \n--\n…\n'), []);
});

test('过滤命令：字面量 ERE 转义与 grep 指令形态', () => {
  assert.equal(escapeEreLiteral('audit-wx-build'), 'audit-wx-build');
  assert.equal(buildFilterEre(['audit-wx-build', 'audit-wx-engine']), 'audit-wx-build|audit-wx-engine');
  assert.equal(buildFilterEre(['[audit]', 'a.b?', 'x+y(z)']), '\\[audit\\]|a\\.b\\?|x\\+y\\(z\\)');
  assert.equal(buildConsoleAuditCommand(DEFAULT_FILTERS), "grep -nE 'audit-wx-build|audit-wx-engine'");
  assert.equal(buildConsoleAuditCommand(['[audit]']), "grep -nE '\\[audit\\]'");
  assert.equal(buildConsoleAuditCommand(["a'b"]), "grep -nE 'a'\\''b'");
  assert.equal(buildErrorCommand('error|exception'), "grep -iE 'error|exception'");
  assert.equal(buildErrorCommand(''), buildErrorCommand(DEFAULT_ERROR_PATTERN));
  assert.equal(buildConsoleAuditCommand([]), buildConsoleAuditCommand(DEFAULT_FILTERS));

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
  const auditStep = steps.find((step) => step.id === '06-console-audit');
  assert.deepEqual(auditStep.args.slice(-2), ['--command', "grep -nE 'audit-wx-build|audit-wx-engine'"]);
  const screenshotStep = steps.find((step) => step.id === '10-screenshot');
  assert.deepEqual(screenshotStep.args.slice(-6), ['--path', path.join('D:\\out dir', 'simulator.png'), '--wait', '2', '--optimize', 'false']);
  assert.equal(steps.find((step) => step.id === '03-open').waitAfterMs, 8000);
  assert.equal(steps.find((step) => step.id === '04-refresh').waitAfterMs, 12000);
  assert.equal(steps.find((step) => step.id === '11-close').waitAfterMs, 2000);
});

test('deriveProbeSignals：关键行/实例化/loadFont/boot prewarm 解析，skipped 不算成功信号', () => {
  const lines = parseConsoleLines(ALL_CONSOLE_LINES.join('\n'));
  const signals = deriveProbeSignals(lines, []);
  assert.equal(signals.flags.hasAuditWxBuild, true);
  assert.equal(signals.flags.hasAuditWxEngine, true);
  assert.equal(signals.flags.hasProbeWasm, true);
  assert.equal(signals.flags.hasWasmInstantiate, true);
  assert.equal(signals.flags.hasProbeLoadFont, true);
  assert.equal(signals.flags.hasLoadFontSkipped, false);
  assert.equal(signals.flags.hasWasmSkipped, false);
  assert.equal(signals.flags.hasBootPrewarm, true);
  assert.equal(signals.flags.hasMountLine, true);
  assert.equal(signals.flags.hasConsoleError, false);
  assert.equal(signals.keyLines.auditWxBuild.length, 5);
  assert.equal(signals.keyLines.auditWxEngine.length, 2);
  assert.equal(signals.probeEvidence.wasmInstantiations.length, 1);
  assert.equal(signals.probeEvidence.wasmInstantiations[0].file, 'audit_font_shaper.wasm');
  assert.equal(signals.probeEvidence.wasmInstantiations[0].exportCount, 17);
  assert.ok(signals.probeEvidence.wasmInstantiations[0].exports.includes('fs_check_shaping'));
  assert.ok(signals.probeEvidence.wasmInstantiations[0].exports.includes('__heap_base'));
  assert.deepEqual(signals.probeEvidence.loadFontFamilies, ['Arial']);
  assert.equal(signals.probeEvidence.bootPrewarmMs, 12.5);
  assert.equal(signals.probeEvidence.mountLines.length, 1);
  assert.equal(signals.probeEvidence.mountLines[0].message, '[audit-wx-engine] mount game=boxhead syncMs=4.2');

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
  assert.equal(deriveProbeSignals(lines, [{ message: 'err' }]).flags.hasConsoleError, true);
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
  assert.equal(validateStepResult(consoleStep, { exitCode: 0, error: null }, okParsed({ not: 'string' })), 'console-result-not-string');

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

test('runWxL3EngineProbe：fake runner 成功路径固定顺序、原始输出落盘与 summary 解析', async (t) => {
  const { root, projectDir, outDir } = setupFixture(t);
  const cliPath = makeFakeCli(t, root);
  const { runner, calls } = makeFakeRunner();
  const result = await runWxL3EngineProbe({
    projectDir,
    outDir,
    wechatideCli: cliPath,
    runner,
    now: () => '2026-12-26T02:00:00.000Z',
    sleep: async (ms) => { throw new Error(`sleep should not be called: ${ms}`); },
    openWaitMs: 0,
    refreshWaitMs: 0,
    closeWaitMs: 0,
  });

  assert.equal(result.ok, true);
  assert.equal(result.exitCode, EXIT_OK);
  assert.equal(result.status, 'ok');
  assert.equal(result.summaryPath, path.join(outDir, 'summary.json'));
  assert.deepEqual(calls.map((call) => call.id), STEP_IDS);
  assert.equal(calls.every((call) => call.file === cliPath), true);
  assert.equal(calls.every((call) => call.timeoutMs === 120000), true);
  assert.deepEqual(calls[0].args, ['-c', 'dsh', 'check_wechatide_status', '--skill-version', '0.4.2']);
  assert.deepEqual(calls[1].args, ['-c', 'dsh', 'project_list', '--scope', 'all']);
  assert.deepEqual(calls[2].args, ['-c', 'dsh', 'open_project_window', '--project', projectDir, '--window-mode', 'liteMode']);
  assert.deepEqual(calls[3].args, ['-c', 'dsh', 'simulator_refresh', '--project', projectDir]);
  assert.deepEqual(calls[4].args, ['-c', 'dsh', 'get_simulator_console', '--project', projectDir, '--command', 'grep -n .']);
  assert.deepEqual(calls[5].args, ['-c', 'dsh', 'get_simulator_console', '--project', projectDir, '--command', "grep -nE 'audit-wx-build|audit-wx-engine'"]);
  assert.deepEqual(calls[6].args, ['-c', 'dsh', 'get_simulator_console', '--project', projectDir, '--command', `grep -iE '${DEFAULT_ERROR_PATTERN}'`]);
  assert.deepEqual(calls[7].args, ['-c', 'dsh', 'get_simulator_console', '--project', projectDir, '--command', 'grep -n wasm']);
  assert.deepEqual(calls[8].args, ['-c', 'dsh', 'get_simulator_console', '--project', projectDir, '--command', 'grep -n loadFont']);
  assert.deepEqual(calls[9].args, ['-c', 'dsh', 'simulator_screenshot', '--project', projectDir, '--path', path.join(outDir, 'simulator.png'), '--wait', '2', '--optimize', 'false']);
  assert.deepEqual(calls[10].args, ['-c', 'dsh', 'close_project_window', '--project', projectDir]);
  assert.deepEqual(calls[11].args, ['-c', 'dsh', 'project_list', '--scope', 'all']);
  assert.deepEqual(calls[12].args, ['-c', 'dsh', 'check_wechatide_status', '--skill-version', '0.4.2']);

  // 原始输出逐字节落盘（保留 BOM）；project 目录不被写入。
  const statusRaw = fs.readFileSync(path.join(outDir, '01-status.out'), 'utf8');
  assert.equal(statusRaw.charCodeAt(0), 0xfeff);
  assert.equal(statusRaw, jsonEnvelope('check_wechatide_status', { ...STATUS_OK_RESULT }));
  assert.equal(fs.readFileSync(path.join(outDir, '01-status.err'), 'utf8'), '');
  const files = fs.readdirSync(outDir).sort();
  assert.equal(files.length, STEP_IDS.length * 2 + 2);
  for (const id of STEP_IDS) {
    assert.ok(files.includes(`${id}.out`), `缺少 ${id}.out`);
    assert.ok(files.includes(`${id}.err`), `缺少 ${id}.err`);
  }
  assert.ok(files.includes('simulator.png'));
  assert.ok(files.includes('summary.json'));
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
  assert.equal(summary.steps.length, STEP_IDS.length);
  assert.equal(summary.steps.every((step) => step.exitCode === 0 && step.ok === true && step.failure === null), true);
  assert.equal(summary.keyLines.auditWxBuild.length, 5);
  assert.equal(summary.keyLines.auditWxEngine.length, 2);
  assert.equal(summary.errorLines.length, 0);
  assert.equal(summary.flags.hasAuditWxBuild, true);
  assert.equal(summary.flags.hasAuditWxEngine, true);
  assert.equal(summary.flags.hasProbeWasm, true);
  assert.equal(summary.flags.hasWasmInstantiate, true);
  assert.equal(summary.flags.hasProbeLoadFont, true);
  assert.equal(summary.flags.hasBootPrewarm, true);
  assert.equal(summary.flags.hasMountLine, true);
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
  assert.deepEqual(summary.probeEvidence.negativeSignals, []);
  assert.equal(summary.probeEvidence.wasmInstantiations[0].file, 'audit_font_shaper.wasm');
  assert.equal(summary.probeEvidence.wasmInstantiations[0].exportCount, 17);
  assert.equal(summary.probeEvidence.bootPrewarmMs, 12.5);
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
  assert.equal(summary.waits.applied.length, 0);
  assert.deepEqual(summary.failures, []);
  assert.equal(summary.aborted, null);

  assert.equal(summary.console.all.lines.length, 8);
  assert.equal(summary.console.audit.lines.length, 7);
  assert.equal(summary.console.audit.lineCount, 7);
  assert.equal(summary.console.error.lines.length, 0);
  assert.equal(summary.console.wasm.lines.length, 1);
  assert.equal(summary.console.loadFont.lines.length, 1);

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
  const base = makeFakeRunner();
  const calls = [];
  const runner = async (call) => {
    calls.push(call);
    if (call.id === '06-console-audit') {
      return {
        exitCode: 0,
        stdout: jsonEnvelope('get_simulator_console', consolePayload([...ALL_CONSOLE_LINES, '10:["[log]","[custom] a+b literal"]'])),
        stderr: '',
      };
    }
    return base.runner(call);
  };
  const filters = ['audit-wx-engine', '[custom] a+b'];
  const result = await runWxL3EngineProbe({
    projectDir,
    outDir,
    wechatideCli: cliPath,
    filters,
    runner,
    openWaitMs: 0,
    refreshWaitMs: 0,
    closeWaitMs: 0,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.summary.filters, filters);
  const auditCall = calls.find((call) => call.id === '06-console-audit');
  const command = auditCall.args[auditCall.args.indexOf('--command') + 1];
  assert.equal(command, "grep -nE 'audit-wx-engine|\\[custom\\] a\\+b'");
  assert.equal(result.summary.console.audit.lines.length, 3);
  assert.equal(result.summary.console.audit.lines.every((line) => filters.some((filter) => line.message.includes(filter))), true);
  assert.equal(result.summary.console.audit.rawLineCount, 8);
  assert.equal(result.summary.console.audit.lineCount, 3);
  assert.equal(result.summary.keyLines.auditWxBuild.length, 5);
  assert.equal(result.summary.keyLines.auditWxEngine.length, 2);
  assert.equal(result.summary.flags.hasBootPrewarm, true);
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
    assert.match(audit.failure, /^runner-error: /);
    assert.match(audit.failure, /spawn EINVAL/);
    assert.equal(result.summary.console.audit.lines.length, 0);
    assert.equal(fs.existsSync(path.join(outDir, '06-console-audit.out')), true);
  }
});

test('runWxL3EngineProbe：console error 行解析并 fail-closed；console-all 的 [error] 行同样计入', async (t) => {
  {
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const base = makeFakeRunner();
    const errorLines = [
      '9:["[error]","ReferenceError: foo is not defined"]',
      'TypeError: plain error line',
    ];
    const runner = async (call) => {
      if (call.id === '07-console-error') {
        return { exitCode: 0, stdout: jsonEnvelope('get_simulator_console', consolePayload(errorLines)), stderr: '' };
      }
      return base.runner(call);
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
    assert.equal(result.status, 'fail-closed');
    assert.equal(result.summary.errorLines.length, 2);
    assert.equal(result.summary.console.error.lines.length, 2);
    assert.equal(result.summary.errorLines[0].message, 'ReferenceError: foo is not defined');
    assert.equal(result.summary.errorLines[0].level, 'error');
    assert.equal(result.summary.errorLines[1].message, 'TypeError: plain error line');
    assert.equal(result.summary.errorLines[1].line, null);
    assert.equal(result.summary.flags.hasConsoleError, true);
    assert.equal(result.summary.failures.includes('console-error-lines: 2'), true);
    assert.equal(result.summary.flags.hasProbeWasm, true);
  }
  {
    const { root, projectDir, outDir } = setupFixture(t);
    const cliPath = makeFakeCli(t, root);
    const base = makeFakeRunner();
    const runner = async (call) => {
      if (call.id === '05-console-all') {
        return {
          exitCode: 0,
          stdout: jsonEnvelope('get_simulator_console', consolePayload([
            '1:["[info]","Wechat Lib:3.18.3"]',
            '2:["[error]","APPID_ERROR: invalid appid"]',
            ...ALL_CONSOLE_LINES,
          ])),
          stderr: '',
        };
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
});

test('runWxL3EngineProbe：build-wx.mjs/M431 真实负向探针日志不伪造 ok/正向 flag，且 fail-closed', async (t) => {
  const { root, projectDir, outDir } = setupFixture(t);
  const cliPath = makeFakeCli(t, root);
  const base = makeFakeRunner();
  const negativeMessages = [
    '[audit-wx-build] probe wasm unavailable: no instantiate host',
    '[audit-wx-build] probe wasm instantiate failed: audit_font_shaper.wasm CompileError: boom',
    '[audit-wx-build] probe wasm error: TypeError: instantiate boom',
    '[audit-wx-build] probe loadFont unavailable',
    '[audit-wx-build] probe loadFont family=null',
    '[audit-wx-build] probe loadFont error: loadFont is not a function',
    '[audit-wx-engine] mount failed game=null code=MOUNT_FAILED stage=kernelMount message="boom"',
  ];
  const negativeLines = negativeMessages.map((message, index) => `${index + 3}:${JSON.stringify(['[log]', message])}`);
  const runner = async (call) => {
    if (call.id === '05-console-all' || call.id === '06-console-audit') {
      return { exitCode: 0, stdout: jsonEnvelope('get_simulator_console', consolePayload(negativeLines)), stderr: '' };
    }
    if (call.id === '07-console-error') {
      return { exitCode: 0, stdout: jsonEnvelope('get_simulator_console', ''), stderr: '' };
    }
    if (call.id === '08-console-wasm') {
      return { exitCode: 0, stdout: jsonEnvelope('get_simulator_console', negativeLines.slice(0, 3).join('\n')), stderr: '' };
    }
    if (call.id === '09-console-loadfont') {
      return { exitCode: 0, stdout: jsonEnvelope('get_simulator_console', negativeLines.slice(3, 6).join('\n')), stderr: '' };
    }
    return base.runner(call);
  };
  const result = await runWxL3EngineProbe({
    projectDir,
    outDir,
    wechatideCli: cliPath,
    runner,
    openWaitMs: 0,
    refreshWaitMs: 0,
    closeWaitMs: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.exitCode, EXIT_FAIL_CLOSED);
  assert.equal(result.status, 'fail-closed');
  assert.equal(result.summary.steps.length, STEP_IDS.length);
  assert.equal(result.summary.steps.every((step) => step.ok === true && step.exitCode === 0), true);
  assert.equal(result.summary.errorLines.length, 0);
  assert.equal(result.summary.console.error.lines.length, 0);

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
  assert.equal(flags.hasConsoleError, false);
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

test('runWxL3EngineProbe：默认等待 8000/12000/2000ms 经可注入 sleep，不真实阻塞', async (t) => {
  const { root, projectDir, outDir } = setupFixture(t);
  const cliPath = makeFakeCli(t, root);
  const { runner } = makeFakeRunner();
  const slept = [];
  const result = await runWxL3EngineProbe({
    projectDir,
    outDir,
    wechatideCli: cliPath,
    runner,
    sleep: async (ms) => { slept.push(ms); },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(slept, [8000, 12000, 2000]);
  assert.deepEqual(result.summary.waits, {
    openMs: 8000,
    refreshMs: 12000,
    closeMs: 2000,
    applied: [
      { after: '03-open', ms: 8000 },
      { after: '04-refresh', ms: 12000 },
      { after: '11-close', ms: 2000 },
    ],
  });
});

test('runWxL3EngineProbe：自定义 screenshot/summary 文件名仅落 out 目录', async (t) => {
  const { root, projectDir, outDir } = setupFixture(t);
  const cliPath = makeFakeCli(t, root);
  const { runner, calls } = makeFakeRunner();
  const result = await runWxL3EngineProbe({
    projectDir,
    outDir,
    wechatideCli: cliPath,
    runner,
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
  const shotCall = calls.find((call) => call.id === '10-screenshot');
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
    const base = makeFakeRunner();
    const runner = async (call) => {
      if (call.id === '10-screenshot') {
        const requested = call.args[call.args.indexOf('--path') + 1];
        return {
          exitCode: 0,
          stdout: jsonEnvelope('simulator_screenshot', { success: true, path: requested, imageWidth: 355, imageHeight: 769 }),
          stderr: '',
        };
      }
      return base.runner(call);
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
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
    const base = makeFakeRunner();
    const runner = async (call) => {
      if (call.id === '10-screenshot') {
        const requested = call.args[call.args.indexOf('--path') + 1];
        fs.writeFileSync(requested, Buffer.alloc(0));
        return {
          exitCode: 0,
          stdout: jsonEnvelope('simulator_screenshot', { success: true, path: requested, imageWidth: 355, imageHeight: 769 }),
          stderr: '',
        };
      }
      return base.runner(call);
    };
    const result = await runWxL3EngineProbe({ projectDir, outDir, wechatideCli: cliPath, runner, openWaitMs: 0, refreshWaitMs: 0, closeWaitMs: 0 });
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
    const base = makeFakeRunner();
    const outsidePath = path.join(root, 'outside.png');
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
    '--command', "grep -nE 'audit-wx-build|audit-wx-engine'",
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
  assert.equal(line.includes(`--command "grep -nE 'audit-wx-build|audit-wx-engine'"`), true);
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

test('main / CLI：--help 退出 0；参数错误不写盘；缺 CLI 真实进程退出 2 且只写 summary.json', async (t) => {
  {
    let out = '';
    let err = '';
    const code = await main(['--help'], { writeStdout: (s) => { out += s; }, writeStderr: (s) => { err += s; } });
    assert.equal(code, EXIT_OK);
    assert.match(out, /用法：node audit\/tools\/wx-evidence-prep\/wx-l3-engine-probe\.mjs/);
    assert.match(out, /\[证据层级: L3-模拟器\]/);
    assert.match(out, /\[L3-模拟器\]/);
    assert.equal(err, '');
    assert.equal(formatUsage().includes('退出码：0=采集完成、console error 为空且无负向探针信号'), true);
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
    const { runner } = makeFakeRunner();
    let out = '';
    let err = '';
    const code = await main(
      [
        '--project', projectDir, '--out', outDir,
        '--wechatide', path.join(root, 'fake.cmd'),
        '--open-wait-ms', '0', '--refresh-wait-ms', '0', '--close-wait-ms', '0',
      ],
      {
        runner,
        fileExists: () => true,
        now: () => '2026-12-26T02:00:00.000Z',
        writeStdout: (s) => { out += s; },
        writeStderr: (s) => { err += s; },
      },
    );
    assert.equal(code, EXIT_OK);
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.evidenceTag, EVIDENCE_TAG);
    assert.equal(err, '');
    assert.equal(JSON.parse(fs.readFileSync(path.join(outDir, 'summary.json'), 'utf8')).ok, true);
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
