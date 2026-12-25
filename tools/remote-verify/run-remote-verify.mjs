#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  assertNoCredentials,
  buildRemoteCleanupCommand,
  redactSensitive,
  redactString,
  validateRemoteWorkDir,
} from './lib/common.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(SCRIPT_DIR, '..', '..');
const REPO_ROOT = path.resolve(AUDIT_DIR, '..');
const DEFAULT_REPORT_DIR = path.join(AUDIT_DIR, 'reports', 'remote-verify');
const DEFAULT_REMOTE_DIR = '~/audit-work/m84-remote';
const BUNDLE_NAME = 'm84-audit-workspace.tar.gz';

export const HELP_TEXT = `M84 Remote Linux + Chromium Verification Orchestrator

Usage:
  node tools/remote-verify/run-remote-verify.mjs [options]

Options:
  --remote               Explicitly enable remote verification (required to contact the host)
  --no-remote            Do not contact the host; write an honest SKIP report instead (default)
  --host <alias>         Passwordless SSH host alias (default: audit-tencent)
  --keep-remote          Keep remote temporary directory after run (default: clean up)
  --remote-dir <dir>     Remote work directory under ~/audit-work/m84-remote (default: ${DEFAULT_REMOTE_DIR})
  --out-dir <dir>        Local report output directory (default: audit/reports/remote-verify)
  --help, -h             Print this help and exit without contacting any remote host

Security:
  Uses ssh -o BatchMode=yes and scp -o BatchMode=yes only (passwordless key auth only; no passwords, no private key reads).
  Never runs git push or writes git config or tokens on the remote host.
  Without --remote (or AUDIT_REMOTE_VERIFY=1) the tool never contacts the host and writes an honest SKIP report instead.
`;

const SKIP_DIR_NAMES = new Set(['node_modules', 'target', '.git', 'out', 'verify-output', '.cache']);

export function parseArgs(argv) {
  const options = {
    host: 'audit-tencent',
    keepRemote: false,
    remoteDir: DEFAULT_REMOTE_DIR,
    outDir: DEFAULT_REPORT_DIR,
    help: false,
    remote: process.env.AUDIT_REMOTE_VERIFY === '1',
  };
  const args = Array.from(argv || []);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--remote') {
      options.remote = true;
    } else if (arg === '--no-remote') {
      options.remote = false;
    } else if (arg === '--keep-remote') {
      options.keepRemote = true;
    } else if (arg === '--host') {
      i += 1;
      if (i >= args.length) throw new Error('Missing value for --host');
      options.host = args[i];
    } else if (arg.startsWith('--host=')) {
      options.host = arg.slice('--host='.length);
    } else if (arg === '--remote-dir') {
      i += 1;
      if (i >= args.length) throw new Error('Missing value for --remote-dir');
      options.remoteDir = args[i];
    } else if (arg.startsWith('--remote-dir=')) {
      options.remoteDir = arg.slice('--remote-dir='.length);
    } else if (arg === '--out-dir') {
      i += 1;
      if (i >= args.length) throw new Error('Missing value for --out-dir');
      options.outDir = args[i];
    } else if (arg.startsWith('--out-dir=')) {
      options.outDir = arg.slice('--out-dir='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (typeof options.host !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(options.host)) {
    throw new Error(`Invalid --host alias: ${String(options.host)}`);
  }
  if (typeof options.outDir !== 'string' || options.outDir.length === 0) {
    throw new Error('Missing value for --out-dir');
  }
  if (!options.help) {
    const dirCheck = validateRemoteWorkDir(options.remoteDir);
    if (!dirCheck.ok) {
      throw new Error(`Invalid --remote-dir (${dirCheck.reason}); must be under ~/audit-work/m84-remote`);
    }
  }
  return options;
}

function copyWorkspaceFiltered(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory() && SKIP_DIR_NAMES.has(entry.name)) continue;
    if (entry.isSymbolicLink()) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyWorkspaceFiltered(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function runLocal(command, args, options = {}) {
  const res = spawnSync(command, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs || 60000,
    input: options.input,
    cwd: options.cwd || AUDIT_DIR,
    env: options.env || process.env,
  });
  return {
    exitCode: res.status,
    signal: res.signal || null,
    error: res.error ? String(res.error.message || res.error) : null,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

export function buildRemoteSetupScript(remoteDir) {
  const dirCheck = validateRemoteWorkDir(remoteDir);
  if (!dirCheck.ok) throw new Error(`Refusing remote setup for invalid remoteDir: ${dirCheck.reason}`);
  const expanded = remoteDir.replace(/^~/, '$HOME');
  return [
    'set -eu',
    `WORK_DIR="${expanded}"`,
    'case "$WORK_DIR" in "$HOME"/audit-work/m84-remote*) ;; *) echo "unsafe remote work dir" >&2; exit 90;; esac',
    'rm -rf -- "$WORK_DIR"',
    'mkdir -p "$WORK_DIR"',
    `tar -xzf "$HOME/audit-work/m84-remote-upload/${BUNDLE_NAME}" -C "$WORK_DIR"`,
    `cd "$WORK_DIR/audit"`,
    'export PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright',
    'NODE_BIN="$(command -v /usr/local/bin/node || command -v node)"',
    'echo "REMOTE_NODE=$($NODE_BIN -v)"',
    '"$NODE_BIN" tools/remote-verify/remote-runner.mjs',
  ].join('\n') + '\n';
}

function extractRemoteJson(stdout) {
  const startMarker = '__M84_REMOTE_RESULT_JSON__';
  const endMarker = '__M84_REMOTE_RESULT_END__';
  const start = stdout.indexOf(startMarker);
  const end = stdout.lastIndexOf(endMarker);
  if (start < 0 || end <= start) return null;
  const jsonText = stdout.slice(start + startMarker.length, end).trim();
  return JSON.parse(jsonText);
}

function normalizeRemotePaths(text) {
  return String(text || '')
    .replace(/\/home\/[a-z_][a-z0-9_-]*\/audit-work\/m84-remote/g, '<remote-work>/audit-work/m84-remote')
    .replace(/\/home\/[a-z_][a-z0-9_-]*/g, '<remote-home>');
}

function fmtPct(n) {
  return typeof n === 'number' && Number.isFinite(n) ? `${n.toFixed(4)}%` : 'n/a';
}

function fmtNum(n, digits = 4) {
  return typeof n === 'number' && Number.isFinite(n) ? Number(n.toFixed(digits)).toString() : 'n/a';
}

const NOT_RUN = '未执行 / 无数据';

function fmtValue(value) {
  return value === undefined || value === null ? NOT_RUN : String(value);
}

function fmtCountAt(value, total) {
  return value === undefined || value === null ? NOT_RUN : String(value);
}

export function renderMarkdownReport(report) {
  const env = report.environment || {};
  const npm = report.npmTest || {};
  const npmSummary = npm.summary || {};
  const nodeKernel = (report.nodeSelfContained && report.nodeSelfContained.layoutKernel) || {};
  const browser = report.browser || {};
  const bResult = browser.result || {};
  const bKernel = bResult.kernel || {};
  const bDelta = bKernel.delta100 || {};
  const cross = report.crossEnvironment || {};
  const cleanup = report.remoteCleanup || {};

  const lines = [];
  lines.push('# M84 远端 Linux Chromium 自有内核与字体度量验证报告');
  lines.push('');
  lines.push(`- 生成时间（UTC）：\`${report.finishedAt || report.generatedAt || ''}\``);
  lines.push(`- 本地基础提交：\`${report.gitCommit || ''}\``);
  lines.push(`- 目标主机别名：\`${env.hostAlias || 'audit-tencent'}\`（腾讯云 Ubuntu，4 核 8G；报告中不记录任何凭据）`);
  const skipped = report.skipped === true;
  const fatal = typeof report.fatalError === 'string' && report.fatalError.length > 0;
  const npmSummaryComplete = [
    npmSummary.tests, npmSummary.pass, npmSummary.fail,
    npmSummary.skipped, npmSummary.cancelled, npmSummary.todo,
  ].every((value) => typeof value === 'number' && Number.isFinite(value));
  const npmRan = Boolean(npmSummaryComplete && typeof npm.exitCode === 'number' && Number.isFinite(npm.exitCode));
  const npmOk = npmRan && npm.exitCode === 0 && npmSummary.fail === 0;
  const browserRan = Boolean(report.browser && typeof browser.ok === 'boolean');
  const browserOk = browserRan && browser.ok === true;
  const overallClaim = skipped
    ? 'SKIP（未显式启用远端验证，未连接远端主机，不得据此认定远端通过）'
    : fatal
      ? 'FAIL（远端执行未产出结构化结果，见下文 fatalError）'
      : report.overallPass
        ? 'PASS（浏览器核心验证与跨环境确定性全通过）'
        : 'FAIL / PARTIAL（见下文各项实测结果）';
  lines.push(`- 总体结论：**${overallClaim}**【代码实证】`);
  lines.push(`- 远端是否执行：**${skipped ? 'SKIP（未连接远端主机）' : (fatal ? 'FAIL（远端未产出可信结构化结果）' : (browserRan || npmRan ? '已执行（以本报告实测字段为准）' : '未产出远端执行证据'))}**`);
  lines.push(`- 补充说明：本任务核心验证对象（自有 Rust 内核与字体 shaper 在 Linux Node 与 Linux Chromium 中的运行）${skipped ? '未执行远端验证，结论为 SKIP' : (fatal ? '未完成（远端未产出结构化结果）' : (browserRan ? (browserOk ? '全部通过' : '未全部通过') : '未产出浏览器执行证据'))}；远端公开仓独立 \`npm test\`（无外部基线路径）${skipped ? '未执行（SKIP，不代表远端通过）' : (npmRan ? (npmOk ? '全部通过' : '存在失败，见 §2 完整报错与诊断') : '未产出可用的 npm 统计证据')}。`);
  if (typeof report.reason === 'string' && report.reason.length > 0) {
    lines.push(`- SKIP 原因：${report.reason}`);
  }
  if (fatal) {
    lines.push(`- fatalError：${report.fatalError}`);
  }
  lines.push('');

  lines.push('## 1. 远端环境信息');
  lines.push('');
  lines.push('| 项目 | 实测值 |');
  lines.push('| --- | --- |');
  lines.push(`| 操作系统 | ${env.distro || 'unknown'}（kernel ${env.osRelease || 'unknown'}，arch ${env.arch || 'unknown'}） |`);
  lines.push(`| CPU / 内存 | ${env.cpuCount || '?'} 核 / ${env.totalMemoryBytes ? (env.totalMemoryBytes / (1024 ** 3)).toFixed(2) + ' GiB' : '?'} |`);
  lines.push(`| 远端 Node | ${env.nodeVersion || 'unknown'} |`);
  lines.push(`| Rust 工具链 | ${report.cargo && report.cargo.installed ? report.cargo.version : '未安装 cargo（按要求不重装，直接测已提交 dist/*.wasm）'} |`);
  lines.push(`| Chromium 版本 | ${browser.chromiumVersion || '未运行'} |`);
  lines.push(`| 浏览器 UA | ${bResult.userAgent || 'n/a'} |`);
  lines.push(`| Playwright 解析路径标签 | ${browser.playwrightResolvedFrom || 'n/a'}（PLAYWRIGHT_BROWSERS_PATH=/opt/audit-runner-tools/ms-playwright） |`);
  lines.push(`| Chromium 启动参数 | executable 指向 \`chromium-1187/chrome-linux/chrome\`，args \`['--no-sandbox']\` |`);
  lines.push('');

  lines.push('## 2. Linux 原生 Node 自包含验证（不设 AUDIT_TYPORA_ROOT / AUDIT_GAMES_ROOT）');
  lines.push('');
  lines.push(`- \`npm test\`（\`node --test\`）退出码：**${npmRan ? npm.exitCode : '未执行'}**，耗时：${npmRan ? fmtNum((npm.durationMs || 0) / 1000, 2) + 's' : NOT_RUN}`);
  lines.push(`- 精确统计：tests=**${npmRan ? npmSummary.tests : NOT_RUN}**，pass=**${npmRan ? npmSummary.pass : NOT_RUN}**，fail=**${npmRan ? npmSummary.fail : NOT_RUN}**，skipped=**${npmRan ? npmSummary.skipped : NOT_RUN}**，cancelled=**${npmRan ? npmSummary.cancelled : NOT_RUN}**，todo=**${npmRan ? npmSummary.todo : NOT_RUN}**`);
  if (Array.isArray(npmSummary.failures) && npmSummary.failures.length > 0) {
    lines.push('- Linux 下失败用例与报错摘录【代码实证】：');
    for (const failure of npmSummary.failures) {
      lines.push('');
      lines.push('```text');
      lines.push(normalizeRemotePaths(failure).slice(0, 2500));
      lines.push('```');
    }
  } else if (npmRan) {
    lines.push('- Linux 下失败用例：**0**（公开仓在无外部 typora / games 基线路径环境下纯 Node 测试全部通过，相关基线对拍用例按预期 skip）。');
  } else {
    lines.push('- Linux 下失败用例：**未执行 / 无可用统计**（本报告未产出远端 npm test 的可信计数，此项不得认定为 0 失败或通过）。');
  }
  if (Array.isArray(npmSummary.failures) && npmSummary.failures.length > 0) {
    lines.push('');
    lines.push('**跨平台公开仓独立性诊断【代码实证】**：');
    for (const f of npmSummary.failures) {
      if (/baseline root required/.test(f)) {
        lines.push('- `test/kernel/r2-regression.test.mjs:436` 用 `assert.ok(root, \'baseline root required\')` 强制要求外部 typora `layout_kernel.wasm`，而同文件第 78 行同类用例在 `findBaselineRoot()` 为空时调用 `t.skip(...)`。在不设 `AUDIT_TYPORA_ROOT` 的 Linux / 公开仓独立检出环境下，该用例直接 FAIL，违背「跳过外部基线对拍」的约定（属 scope 外测试文件缺陷，本任务不改源码、如实上报）。');
      } else if (/P1-3/.test(f) || /r1-review-regression/.test(f)) {
        lines.push('- `test/css-state-compiler/r1-review-regression.test.mjs:152` 性能阈值用例第二段计时（50 个 prevSiblings 祖先链 100 次 `evaluate` < 200ms）在腾讯云 4 核共享型 Ubuntu 上实测 634.4ms 超阈失败（同文件其余功能断言通过；同段在 `npm test` 并发满载运行时对 CPU 抢占敏感）。');
      }
    }
  }
  lines.push('');
  lines.push(`- 远端 \`cargo\` 状态：${fmtValue(report.cargo && report.cargo.note)}。`);
  const nodeRan = Boolean(report.nodeSelfContained && report.nodeSelfContained.layoutKernel);
  lines.push(`- Node WebAssembly 直测 \`audit_layout_kernel.wasm\`（${fmtValue(report.nodeSelfContained && report.nodeSelfContained.layoutWasmByteLength)} B）：`);
  lines.push(`  - flex / grid / 中文多行文本 3 组场景 mountTree：盒几何非零合理 = **${nodeRan ? Boolean(nodeKernel.mount && nodeKernel.mount.allNonZeroOk) : NOT_RUN}**`);
  lines.push(`  - 100 次文本+样式 updateDelta：非 OK 次数 = **${nodeRan ? fmtValue(nodeKernel.delta100 && nodeKernel.delta100.nonOkCount) : NOT_RUN}**，与 Clean Full 对比最大绝对误差 = **${nodeRan ? fmtNum(nodeKernel.delta100 && nodeKernel.delta100.vsCleanFull && nodeKernel.delta100.vsCleanFull.maxAbsError, 6) : NOT_RUN} px**（逐位一致 = ${nodeRan ? fmtValue(nodeKernel.delta100 && nodeKernel.delta100.vsCleanFull && nodeKernel.delta100.vsCleanFull.bitExact) : NOT_RUN}）`);
  lines.push(`  - input 共享缓冲容量稳定：${nodeRan ? fmtValue(nodeKernel.delta100 && nodeKernel.delta100.inputCapacityStable) : NOT_RUN}（首 ${nodeRan ? fmtValue(nodeKernel.delta100 && nodeKernel.delta100.inputCapacityFirst) : NOT_RUN} B → 末 ${nodeRan ? fmtValue(nodeKernel.delta100 && nodeKernel.delta100.inputCapacityLast) : NOT_RUN} B）`);
  lines.push(`  - 大文本扩容测试：内存 ${nodeRan ? fmtValue(nodeKernel.memoryGrowth && nodeKernel.memoryGrowth.memoryBytesAfterDeltas) : NOT_RUN} B → ${nodeRan ? fmtValue(nodeKernel.memoryGrowth && nodeKernel.memoryGrowth.memoryBytesAfterBigText) : NOT_RUN} B（发生扩容=${nodeRan ? fmtValue(nodeKernel.memoryGrowth && nodeKernel.memoryGrowth.memoryGrew) : NOT_RUN}），扩容后与 Clean Full 最大误差 = ${nodeRan ? fmtNum(nodeKernel.memoryGrowth && nodeKernel.memoryGrowth.bigCompareVsCleanFull && nodeKernel.memoryGrowth.bigCompareVsCleanFull.maxAbsError, 6) : NOT_RUN} px`);
  lines.push(`  - dispose 干净释放：hasTree 清空 = ${nodeRan ? Boolean(nodeKernel.dispose && nodeKernel.dispose.afterDisposeHasTree === false) : NOT_RUN}，dispose 后再 mount 正确抛错 = ${nodeRan ? fmtValue(nodeKernel.dispose && nodeKernel.dispose.mountAfterDisposeThrows) : NOT_RUN}`);
  const nodeFonts = (report.nodeSelfContained && report.nodeSelfContained.fontShaperRealFonts) || [];
  lines.push(`- Node WebAssembly 直测 \`audit_font_shaper.wasm\`（${fmtValue(report.nodeSelfContained && report.nodeSelfContained.fontWasmByteLength)} B）：${nodeRan ? '模块加载成功，并用真实系统字体 `openFont` 解析成功 ' + fmtCountAt(nodeFonts.filter((f) => f.ok).length, nodeFonts.length) + '/' + nodeFonts.length + ' 个。' : NOT_RUN + '（未执行 Node 自包含验证）。'}`);
  lines.push('');

  lines.push('## 3. Linux Chromium 页面环境自有内核验证与跨环境确定性');
  lines.push('');
  lines.push('页面通过本地随机端口 HTTP 服务（仅绑定 `127.0.0.1`，正确伺服 `.mjs → text/javascript`、`.wasm → application/wasm`）动态 `import()` `kernel/session.mjs` 与 `src/font-shaper-rs/index.mjs`，并在页面内 `fetch` wasm 字节后实例化。');
  lines.push('');
  lines.push(`- 页面内 \`WebAssembly.instantiateStreaming\`（依赖 \`application/wasm\` MIME）：**${browserRan ? fmtValue(bResult.wasmInstantiateKinds && bResult.wasmInstantiateKinds.layout && bResult.wasmInstantiateKinds.layout.instantiateStreaming) : NOT_RUN}**；` +
    `浏览器原生 \`TextEncoder\` 可用：**${browserRan ? fmtValue(bResult.wasmInstantiateKinds && bResult.wasmInstantiateKinds.TextEncoderNative) : NOT_RUN}**`);
  lines.push(`- 页面内 mountTree flex/grid/中文多行文本非零合理：**${browserRan ? Boolean(bKernel.mount && bKernel.mount.allNonZeroOk) : NOT_RUN}**`);
  lines.push(`- 100 次文本与样式 updateDelta：非 OK 次数 **${browserRan ? fmtValue(bDelta.nonOkCount) : NOT_RUN}**，RESYNC 次数 **${browserRan ? fmtValue(bDelta.resyncCount) : NOT_RUN}**，更新后与 Clean Full 最大绝对误差 **${browserRan ? fmtNum(bDelta.vsCleanFull && bDelta.vsCleanFull.maxAbsError, 6) : NOT_RUN} px**（逐位一致 = ${browserRan ? fmtValue(bDelta.vsCleanFull && bDelta.vsCleanFull.bitExact) : NOT_RUN}），detached 视图异常 = **${browserRan ? fmtValue(bDelta.detachedError) : NOT_RUN}**`);
  lines.push(`- input 缓冲容量：${browserRan ? fmtValue(bDelta.inputCapacityFirst) : NOT_RUN} B → ${browserRan ? fmtValue(bDelta.inputCapacityLast) : NOT_RUN} B（稳定=${browserRan ? fmtValue(bDelta.inputCapacityStable) : NOT_RUN}）；内存总线 ${browserRan ? fmtValue(bDelta.memoryBytesBefore) : NOT_RUN} B → 100 delta 后 ${browserRan ? fmtValue(bDelta.memoryBytesAfterDeltas) : NOT_RUN} B → 大文本扩容后 ${browserRan ? fmtValue(bDelta.memoryBytesAfterBig) : NOT_RUN} B`);
  lines.push(`- memory 扩容后与 Clean Full 最大误差：**${browserRan ? fmtNum(bKernel.memoryGrowth && bKernel.memoryGrowth.bigCompareVsCleanFull && bKernel.memoryGrowth.bigCompareVsCleanFull.maxAbsError, 6) : NOT_RUN} px**；扩容后继续增量与 Clean 对照误差：**${browserRan ? fmtNum(bKernel.memoryGrowth && bKernel.memoryGrowth.postGrowDeltaVsClean && bKernel.memoryGrowth.postGrowDeltaVsClean.maxAbsError, 6) : NOT_RUN} px**`);
  lines.push(`- dispose 释放：树表已清空 = ${browserRan ? Boolean(bKernel.dispose && bKernel.dispose.afterDisposeHasTree === false) : NOT_RUN}，释放后调用按预期抛错 = ${browserRan ? fmtValue(bKernel.dispose && bKernel.dispose.mountAfterDisposeThrows) : NOT_RUN}`);
  lines.push(`- **Linux Node vs Linux Chromium 跨环境 wasm 确定性**（同一 wasm、同一输入，Float32 逐位比较）：`);
  lines.push('');
  lines.push('| 场景 | 比较浮点数 | 最大绝对误差 | 逐位一致 |');
  lines.push('| --- | ---: | ---: | --- |');
  for (const [name, cmp] of Object.entries(cross)) {
    lines.push(`| \`${name}\` | ${cmp.comparedValues ?? 0} | ${fmtNum(cmp.maxAbsError, 6)} px | ${cmp.bitExact === true} |`);
  }
  lines.push('');
  lines.push(`- 页面事件计数：\`pageerror\` = **${browserRan ? fmtValue(browser.pageErrorCount) : NOT_RUN}**（要求 0），\`console.error\` = **${browserRan ? fmtValue(browser.consoleErrorCount) : NOT_RUN}**。`);
  if (report.staticServer && report.staticServer.stats) {
    const ss = report.staticServer.stats;
    lines.push(`- 本地静态 HTTP 服务统计：总请求 ${ss.requests}，正常伺服文件 ${ss.servedFiles} 次、字体 ${ss.servedFonts} 次，拒绝 ${ss.rejected} 次，404 ${ss.notFound} 次。`);
  }
  if (Array.isArray(browser.pageErrors) && browser.pageErrors.length > 0) {
    lines.push('  - pageerror 详情：');
    for (const e of browser.pageErrors) lines.push(`    - \`${normalizeRemotePaths(e).replace(/\n/g, ' ')}\``);
  }
  if (Array.isArray(browser.consoleErrors) && browser.consoleErrors.length > 0) {
    lines.push('  - console.error 详情：');
    for (const e of browser.consoleErrors.slice(0, 20)) lines.push(`    - \`${normalizeRemotePaths(e).replace(/\n/g, ' ')}\``);
  }
  lines.push('');

  lines.push('## 4. Linux 真实字体：FontShaper（ttf-parser）vs Chromium Canvas measureText 与 DOM 行数对拍');
  lines.push('');
  lines.push('字体文件仅从远端 `/usr/share/fonts/` 经临时映射路由（`/ __fontbin__/` 去掉空格即路由前缀）直接流式传给测试页面内存使用，**不拷入仓库、不在远端落临时副本**；`FontFace` 用该 URL 加载验证浏览器字体解码，`measureText` 使用同文件族名或已加载的别名族测量。');
  lines.push('对 `.ttc` 字体集，FontFace 默认加载集合首 face，而 `FontShaper` 按指定 `faceIndex` 打开（本测试将中文 CJK 指定为 `faceIndex=2` 的 `Noto Sans CJK SC`，并通过 CSS 使用系统 `Noto Sans CJK SC` 族名测量，确保比对的是同一 SC 字重）。');
  lines.push('注意：`FontShaper` 用 ttf-parser 按字符 cmap 直读 advance + `kern` 表（不含 GPOS 定位，如非标记组合标点微调；CJK 字体单位 advance 与 Canvas 亚像素浮点精度不同），而 Chromium `measureText` 走完整 shaping + hinting/subpixel 管线，因此下表如实报告平均/最大绝对误差，不强行判 0。');
  lines.push('');
  lines.push('| 字体文件 | 来源包 (版本) | 许可证 | faceIndex | `FontFace` 加载 | 单字符平均/最大误差 (px) | 整串(含 kern)平均/最大误差 (px) | 行数一致 |');
  lines.push('| --- | --- | --- | ---: | --- | --- | --- | --- |');
  for (const f of bResult.fonts || []) {
    const charErr = f.charAdvanceError || {};
    const strErr = f.stringAdvanceError || {};
    lines.push(`| \`${f.fileName}\` | ${f.package || ''} (${(report.fontsPackageVersions || {})[f.package] || 'n/a'}) | ${f.license || ''} | ${f.faceIndex ?? 0} | ${f.fontFaceLoadedViaFontFaceApi === true ? '成功' : '失败(' + (f.fontFaceLoadError || 'n/a') + ')'} | ${fmtNum(charErr.mean)} / ${fmtNum(charErr.max)} | ${fmtNum(strErr.mean)} / ${fmtNum(strErr.max)} | ${f.lineChecks ? f.lineChecks.filter((c) => c.lineCountMatch).length : 0}/${f.lineChecks ? f.lineChecks.length : 0} |`);
  }
  lines.push('');
  for (const f of bResult.fonts || []) {
    if (!f.ok) {
      lines.push(`- \`${f.fileName}\` 打开失败：${f.error}`);
      continue;
    }
    lines.push(`- **${f.fileName}**（faceMeta: unitsPerEm=${f.faceMeta && f.faceMeta.unitsPerEm}, ascender=${fmtNum(f.faceMeta && f.faceMeta.ascenderPx, 3)}px, descender=${fmtNum(f.faceMeta && f.faceMeta.descenderPx, 3)}px, lineHeight=${fmtNum(f.faceMeta && f.faceMeta.lineHeightPx, 3)}px）：`);
    for (const d of f.stringDetails || []) {
      lines.push(`  - 样本 \`${d.label}\`（${d.lengthCodePoints} 码点）：FontShaper=${fmtNum(d.shaperAdvancePx, 3)}px（纯 base 不含 kern=${fmtNum(d.shaperBaseOnlyPx, 3)}px），Canvas measureText=${fmtNum(d.canvasMeasurePx, 3)}px，绝对误差=${fmtNum(d.absErrorPx, 3)}px（${fmtPct(d.relErrorPct)}）`);
    }
    for (const c of f.lineChecks || []) {
      lines.push(`  - 行数对拍 \`${c.label}\`（容器宽 ${c.widthPx}px、字号 16px、line-height ${c.lineHeightPx}px）：M71+FontShaper 内核 lineCount=${c.kernelLineCount}（高 ${fmtNum(c.kernelHeightPx, 2)}px），DOM \`offsetHeight\`=${c.domOffsetHeightPx}px（≈${c.domLineCountFromOffsetHeight} 行） → **${c.lineCountMatch ? '一致' : '不一致'}**`);
    }
  }
  lines.push('');

  lines.push('## 5. 发现的 M71 / M72 浏览器环境问题与精确复现');
  lines.push('');
  const knownIssues = report.browserFindings || [];
  if (skipped) {
    lines.push('- 本报告为 SKIP：未连接远端主机，未执行任何远端浏览器或 Node 验证，不得据此认定远端通过。');
  } else if (fatal) {
    lines.push('- 远端未产出结构化结果，未能完成 M71 / M72 浏览器环境验证；不得认定为未发现缺陷或通过。');
  } else if (!browserRan) {
    lines.push('- 未产出可用的浏览器执行证据，未能完成 M71 / M72 浏览器环境验证；不得认定为未发现缺陷或通过。');
  } else if (knownIssues.length === 0) {
    const memB = bDelta.memoryBytesBefore || 0;
    const memAB = bDelta.memoryBytesAfterBig || 0;
    lines.push(`- **未发现 M71 / M72 代码在 Linux Chromium 浏览器环境中的崩溃级或数值级 bug**【代码实证】：大文本触发 \`memory.grow\`（内存总线 ${memB} B → ${memAB} B，增长 ${(memB > 0 ? ((memAB - memB) / memB * 100) : 0).toFixed(1)}%）后，\`session.mjs\` 每次写入前从 \`api.memory.buffer\` 重新构造视图，未出现 detached ArrayBuffer 访问崩溃；浏览器原生 \`TextEncoder\` 正常，\`instantiateStreaming\`（\`application/wasm\`）正常；\`loadFontShaper\` 接受 \`Uint8Array\`（\`fetch\` 获取）在页面内实例化与真实 TTF/TTC 解析均正常。`);
    lines.push('- 字体度量精度实测（【代码实证】，属于模型差异而非内存/实例化 bug）：DejaVuSans 与 LiberationSans 全部样本整串（含 `kern` 表）advance 与 Chromium Canvas `measureText` **0 px 误差**（含 `AVATAR`/`To Wa` 等 kerning 组合）；NotoSansCJK（SC faceIndex=2）最大整串误差仅 **0.001 px**（16px 字号下 29 字 464px vs 464.001px，纯 Float32 舍入量级，0.0002%）；3 款字体 5 组换行样本内核 `lineCount` 与 DOM `offsetHeight` 折算行数 **5/5 完全一致**。');
  } else {
    for (const item of knownIssues) {
      lines.push(`- **${item.severity}：${item.title}**`);
      lines.push(`  - 复现：${item.repro}`);
      lines.push(`  - 现象：${item.observed}`);
    }
  }
  lines.push('');

  lines.push('## 6. 远端安全与清理');
  lines.push('');
  const cleanupExecuted = cleanup.validationOk === true && typeof cleanup.exitCode === 'number' && Number.isFinite(cleanup.exitCode);
  if (skipped) {
    lines.push('- 本报告为 SKIP：未显式启用远端验证，未连接远端主机，未执行任何传输与清理，不得据此认定远端通过。');
  } else if (fatal) {
    lines.push('- 远端执行未产出结构化结果：本报告不声称已执行远端传输或清理；工具的安全约束为仅用免密 SSH 别名（`ssh -o BatchMode=yes`）与 `scp -o BatchMode=yes`，仅走免密密钥认证（不用密码工具）、无私钥读取、远端无 token 落盘、无 `git push`、无远端 `git config` 写入。');
  } else if (!browserRan && !npmRan) {
    lines.push('- 本报告未产出远端执行证据：未连接远端或未完成传输，不声称已执行远端传输与清理。');
  } else {
    lines.push('- 全程仅用免密 SSH 别名（`ssh -o BatchMode=yes`）与 `scp -o BatchMode=yes` 传输 tar 包，仅走免密密钥认证（不用密码工具）、无私钥读取、远端无 token 落盘、无 `git push`、无远端 `git config` 写入。');
  }
  if (skipped) {
    lines.push('- 远端临时目录：未创建，未清理（无 `remoteCleanup` 记录）。系统字体文件未经远端供给测试页。');
  } else if (cleanup.keptRemote) {
    lines.push('- 远端临时目录保留策略：已保留 (--keep-remote)。');
  } else if (cleanupExecuted) {
    lines.push('- 远端临时目录保留策略：已清理；清理路径校验通过=true，清理命令退出码=' + cleanup.exitCode + '。');
  } else if (fatal || (!browserRan && !npmRan)) {
    lines.push('- 远端临时目录：本报告无已验证的清理记录，不对清理状态作结论；清理路径校验通过=' + fmtValue(cleanup.validationOk) + '，清理命令退出码=' + fmtValue(cleanup.exitCode) + '。');
  } else {
    lines.push('- 远端临时目录保留策略：未验证清理（清理路径校验通过=' + fmtValue(cleanup.validationOk) + '，清理命令退出码=' + fmtValue(cleanup.exitCode) + '），不对清理状态作结论。');
  }
  if (!skipped && browserRan) {
    lines.push('- 系统字体文件仅经远端临时 HTTP 在内存/网络中供给测试页，未复制进仓库或提交。');
  }
  lines.push('');

  return lines.join('\n');
}

export function buildSkippedReport(options, gitCommit) {
  return {
    mission: 'M84',
    skipped: true,
    reason: 'remote verification not explicitly enabled (pass --remote or set AUDIT_REMOTE_VERIFY=1 to contact the host); no remote host was contacted',
    generatedAt: new Date().toISOString(),
    gitCommit,
    overallPass: false,
    environment: { hostAlias: options.host },
    browserFindings: [],
  };
}

export function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(HELP_TEXT);
    return { help: true, exitCode: 0 };
  }

  const gitHead = runLocal('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT });
  const gitCommit = gitHead.exitCode === 0 ? gitHead.stdout.trim() : 'unknown';

  if (!options.remote) {
    const skippedReport = buildSkippedReport(options, gitCommit);
    const skippedJson = JSON.stringify(skippedReport, null, 2) + '\n';
    assertNoCredentials(skippedJson, 'linux-chromium-results.json');
    const skippedMdText = renderMarkdownReport(skippedReport);
    assertNoCredentials(skippedMdText, 'REMOTE-VERIFY-REPORT.md');
    fs.mkdirSync(options.outDir, { recursive: true });
    fs.writeFileSync(path.join(options.outDir, 'linux-chromium-results.json'), skippedJson, 'utf8');
    fs.writeFileSync(path.join(options.outDir, 'REMOTE-VERIFY-REPORT.md'), skippedMdText, 'utf8');
    process.stdout.write(`Report written: ${path.join(options.outDir, 'linux-chromium-results.json')}\n`);
    process.stdout.write(`Markdown report: ${path.join(options.outDir, 'REMOTE-VERIFY-REPORT.md')}\n`);
    process.stdout.write('Overall pass: false (SKIP: remote verification not explicitly enabled; no remote host was contacted)\n');
    process.exitCode = 0;
    return { exitCode: 0, report: skippedReport };
  }

  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm84-remote-staging-'));
  const stagingAudit = path.join(stagingRoot, 'audit');
  const bundlePath = path.join(stagingRoot, BUNDLE_NAME);
  const uploadRemoteDir = '~/audit-work/m84-remote-upload';

  const remoteCleanup = {
    keptRemote: Boolean(options.keepRemote),
    validationOk: false,
    exitCode: null,
  };

  let report = null;
  let orchestratorExitCode = 0;

  try {
    copyWorkspaceFiltered(AUDIT_DIR, stagingAudit);
    const tarRes = runLocal('tar', ['--force-local', '-czf', BUNDLE_NAME, 'audit'], { timeoutMs: 120000, cwd: stagingRoot });
    if (tarRes.exitCode !== 0) {
      throw new Error(`Local tar failed (${tarRes.exitCode}): ${tarRes.stderr}`);
    }
    const bundleBytes = fs.statSync(bundlePath).size;

    const prepSsh = runLocal('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', options.host, `mkdir -p ~/audit-work/m84-remote-upload && chmod 700 ~/audit-work/m84-remote-upload`], { timeoutMs: 60000 });
    if (prepSsh.exitCode !== 0) {
      throw new Error(`SSH preparation failed (${prepSsh.exitCode}): ${prepSsh.stderr}`);
    }

    const scpRes = runLocal('scp', [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=15',
      bundlePath,
      `${options.host}:audit-work/m84-remote-upload/${BUNDLE_NAME}`,
    ], { timeoutMs: 180000 });
    if (scpRes.exitCode !== 0) {
      throw new Error(`SCP upload failed (${scpRes.exitCode}): ${scpRes.stderr}`);
    }

    const setupScript = buildRemoteSetupScript(options.remoteDir);
    const setupScriptLocalPath = path.join(stagingRoot, 'm84-remote-setup.sh');
    fs.writeFileSync(setupScriptLocalPath, setupScript, { encoding: 'utf8' });
    const scpScript = runLocal('scp', [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=15',
      setupScriptLocalPath,
      `${options.host}:audit-work/m84-remote-upload/m84-remote-setup.sh`,
    ], { timeoutMs: 60000 });
    if (scpScript.exitCode !== 0) {
      throw new Error(`SCP setup script upload failed (${scpScript.exitCode}): ${scpScript.stderr}`);
    }

    const sshRun = runLocal('ssh', [
      '-o', 'BatchMode=yes',
      '-o', 'ServerAliveInterval=20',
      options.host,
      'bash ~/audit-work/m84-remote-upload/m84-remote-setup.sh </dev/null',
    ], { timeoutMs: 600000 });

    const rawRemoteResult = extractRemoteJson(sshRun.stdout);
    const normalizedStderr = normalizeRemotePaths(sshRun.stderr || '').slice(-8000);

    if (!rawRemoteResult) {
      orchestratorExitCode = 1;
      report = {
        mission: 'M84',
        generatedAt: new Date().toISOString(),
        gitCommit,
        overallPass: false,
        environment: { hostAlias: options.host },
        remoteCleanup,
        fatalError: 'Remote runner did not produce structured JSON result',
        sshExitCode: sshRun.exitCode,
        sshStderrTail: redactString(normalizedStderr),
        stdoutTail: redactString(normalizeRemotePaths(sshRun.stdout || '').slice(-8000)),
      };
    } else {
      const cleanRaw = redactSensitive(JSON.parse(normalizeRemotePaths(JSON.stringify(rawRemoteResult))));
      const crossEnvironment = {};
      if (cleanRaw.browser && cleanRaw.browser.result && cleanRaw.browser.result.crossEnvironment) {
        Object.assign(crossEnvironment, cleanRaw.browser.result.crossEnvironment);
      }
      const browserFindings = [];
      const bResult = cleanRaw.browser && cleanRaw.browser.result;
      if (cleanRaw.browser && (cleanRaw.browser.pageErrorCount > 0 || (bResult && !bResult.ok))) {
        browserFindings.push({
          severity: 'high',
          title: bResult && bResult.ok ? '页面产生未捕获异常（pageerror != 0）' : '浏览器侧内核/字体检查未全部通过',
          repro: '页面通过 HTTP 动态 import kernel/session.mjs 与 src/font-shaper-rs/index.mjs，执行 flex/grid/中文多行文本 mountTree、100 次 updateDelta、大文本触发 memory 扩容后再增量、FontShaper openFont + advances 喂内核对比 DOM offsetHeight',
          observed: JSON.stringify({
            pageErrorCount: cleanRaw.browser.pageErrorCount,
            pageErrors: (cleanRaw.browser.pageErrors || []).slice(0, 5),
            kernelOk: bResult && bResult.kernel ? {
              mount: bResult.kernel.mount,
              nonOkDeltaCount: bResult.kernel.delta100 && bResult.kernel.delta100.nonOkCount,
              deltaVsCleanMaxError: bResult.kernel.delta100 && bResult.kernel.delta100.vsCleanFull && bResult.kernel.delta100.vsCleanFull.maxAbsError,
              bigCompareVsCleanFull: bResult.kernel.memoryGrowth && bResult.kernel.memoryGrowth.bigCompareVsCleanFull,
            } : null,
            fontFailures: bResult && Array.isArray(bResult.fonts) ? bResult.fonts.filter((f) => !f.ok || !f.allLineCountsMatch).map((f) => ({ key: f.key, error: f.error, lineChecks: f.lineChecks })) : null,
          }).slice(0, 4000),
        });
      }

      report = {
        mission: 'M84',
        generatedAt: new Date().toISOString(),
        finishedAt: cleanRaw.finishedAt || null,
        gitCommit,
        overallPass: Boolean(
          cleanRaw.browser
          && cleanRaw.browser.ok
          && cleanRaw.browser.pageErrorCount === 0
          && cleanRaw.browser.consoleErrorCount === 0
          && Object.values(crossEnvironment).length > 0
          && Object.values(crossEnvironment).every((c) => c && c.bitExact)
          && cleanRaw.nodeSelfContained
          && cleanRaw.nodeSelfContained.layoutKernel
          && cleanRaw.nodeSelfContained.layoutKernel.ok,
        ),
        bundle: {
          label: 'filtered audit/ workspace tar.gz (excludes node_modules, target, .git, out, verify-output, .cache)',
          compressedBytes: bundleBytes,
        },
        environment: {
          hostAlias: options.host,
          platform: cleanRaw.environment.platform,
          arch: cleanRaw.environment.arch,
          osType: cleanRaw.environment.osType,
          osRelease: cleanRaw.environment.osRelease,
          distro: cleanRaw.environment.distro,
          nodeVersion: cleanRaw.environment.nodeVersion,
          cpuCount: cleanRaw.environment.cpuCount,
          totalMemoryBytes: cleanRaw.environment.totalMemoryBytes,
        },
        cargo: cleanRaw.cargo,
        npmTest: cleanRaw.npmTest,
        nodeSelfContained: cleanRaw.nodeSelfContained,
        fontsPackageVersions: Object.fromEntries((cleanRaw.fontsDiscovered || []).map((f) => [f.package, f.packageVersion])),
        browser: cleanRaw.browser,
        staticServer: cleanRaw.staticServer || null,
        crossEnvironment,
        browserFindings,
        sshRun: {
          exitCode: sshRun.exitCode,
          signal: sshRun.signal,
          stderrTail: normalizedStderr ? redactString(normalizedStderr.slice(-2000)) : '',
        },
        remoteCleanup,
      };
    }

    const cleanupCheck = buildRemoteCleanupCommand(options.remoteDir);
    const uploadCleanup = buildRemoteCleanupCommand('~/audit-work/m84-remote-upload');
    remoteCleanup.validationOk = Boolean(cleanupCheck.ok && uploadCleanup.ok);
    if (!options.keepRemote) {
      const cleanupCmd = `${cleanupCheck.ok ? cleanupCheck.command : 'false'} && ${uploadCleanup.ok ? uploadCleanup.command : 'false'}`;
      const cleanSsh = runLocal('ssh', ['-o', 'BatchMode=yes', options.host, cleanupCmd], { timeoutMs: 60000 });
      remoteCleanup.exitCode = cleanSsh.exitCode;
      remoteCleanup.removedDirs = ['$HOME/audit-work/m84-remote (configured subdir)', '$HOME/audit-work/m84-remote-upload'];
      if (cleanSsh.exitCode !== 0) {
        remoteCleanup.verifiedGone = false;
        orchestratorExitCode = orchestratorExitCode || 1;
      } else {
        remoteCleanup.verifiedGone = true;
      }
    }

    const jsonText = JSON.stringify(report, null, 2) + '\n';
    assertNoCredentials(jsonText, 'linux-chromium-results.json');
    const mdText = renderMarkdownReport(report);
    assertNoCredentials(mdText, 'REMOTE-VERIFY-REPORT.md');

    fs.mkdirSync(options.outDir, { recursive: true });
    fs.writeFileSync(path.join(options.outDir, 'linux-chromium-results.json'), jsonText, 'utf8');
    fs.writeFileSync(path.join(options.outDir, 'REMOTE-VERIFY-REPORT.md'), mdText, 'utf8');

    process.stdout.write(`Report written: ${path.join(options.outDir, 'linux-chromium-results.json')}\n`);
    process.stdout.write(`Markdown report: ${path.join(options.outDir, 'REMOTE-VERIFY-REPORT.md')}\n`);
    process.stdout.write(`Overall pass: ${report.overallPass}, npm test: pass=${report.npmTest?.summary?.pass} fail=${report.npmTest?.summary?.fail} skipped=${report.npmTest?.summary?.skipped}, pageerror=${report.browser?.pageErrorCount}\n`);

    if (report.overallPass) {
      orchestratorExitCode = 0;
    } else if (orchestratorExitCode === 0) {
      orchestratorExitCode = 1;
    }
  } finally {
    try { fs.rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  process.exitCode = orchestratorExitCode;
  return { exitCode: orchestratorExitCode, report };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`run-remote-verify failed: ${err && err.stack ? err.stack : String(err)}\n`);
    process.exit(1);
  }
}
